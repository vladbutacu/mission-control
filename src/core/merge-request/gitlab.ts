import type {
  MergeRequestInput,
  MergeRequestHumanReview,
  MergeRequestProvider,
  MergeRequestReadyInput,
  MergeRequestReviewSnapshot,
  MergeRequestResult
} from "./types.ts";

type FetchLike = typeof fetch;

/**
 * GitLab exposes draft state only through the merge-request title: a title
 * starting with "Draft:" (or the legacy "WIP:") marks the MR as a draft. The
 * REST API has no boolean draft field, so we add/remove the prefix here.
 */
const GITLAB_DRAFT_PREFIX = "Draft: ";
const GITLAB_DRAFT_TITLE_PATTERN = /^(Draft|WIP|Wip):\s*/;

interface GitlabMergeRequest {
  iid: number;
  web_url: string;
}

interface GitlabMergeRequestDetail {
  target_branch?: string;
  merge_commit_sha?: string;
  squash_commit_sha?: string;
  merged_at?: string | null;
  iid: number;
  title: string;
  web_url: string;
  state?: string;
  draft?: boolean;
  detailed_merge_status?: string;
  diff_refs?: { head_sha?: string | null } | null;
}

interface GitlabChangeRequester {
  id: string;
  username?: string;
}

function validateGitlabMergeRequest(mr: GitlabMergeRequest, context: string): GitlabMergeRequest {
  if (!Number.isInteger(mr.iid) || typeof mr.web_url !== "string" || mr.web_url.trim() === "") {
    throw new Error(`GitLab merge request ${context} returned invalid metadata`);
  }
  return mr;
}

function encodeProjectId(slug: string): string {
  return encodeURIComponent(slug);
}

export function createGitlabMergeRequestProvider(fetchImpl: FetchLike = fetch): MergeRequestProvider {
  return {
    id: "gitlab",
    async createMergeRequest(input: MergeRequestInput, token: string): Promise<MergeRequestResult> {
      const projectId = encodeProjectId(input.repo.slug);
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      };
      const baseUrl = `https://gitlab.com/api/v4/projects/${projectId}/merge_requests`;

      const listUrl = `${baseUrl}?source_branch=${encodeURIComponent(input.sourceBranch)}&state=opened`;
      const listResponse = await fetchImpl(listUrl, { headers });
      if (!listResponse.ok) {
        throw new Error(`GitLab merge request lookup failed (${listResponse.status})`);
      }
      const existing = (await listResponse.json()) as GitlabMergeRequest[];
      if (existing.length > 0 && existing[0]) {
        const mr = validateGitlabMergeRequest(existing[0], "lookup");
        return {
          url: mr.web_url,
          number: mr.iid,
          provider: "gitlab",
          created: false
        };
      }

      // Opened as a draft via the title prefix; the harness removes the prefix
      // (marking the MR ready) only at the final handoff after review accepts.
      const createResponse = await fetchImpl(baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: `${GITLAB_DRAFT_PREFIX}${input.title}`,
          description: input.description,
          source_branch: input.sourceBranch,
          target_branch: input.targetBranch
        })
      });

      if (createResponse.status === 409 || createResponse.status === 422) {
        const retry = await fetchImpl(listUrl, { headers });
        if (retry.ok) {
          const retryExisting = (await retry.json()) as GitlabMergeRequest[];
          if (retryExisting.length > 0 && retryExisting[0]) {
            const mr = validateGitlabMergeRequest(retryExisting[0], "lookup");
            return {
              url: mr.web_url,
              number: mr.iid,
              provider: "gitlab",
              created: false
            };
          }
        }
      }

      if (!createResponse.ok) {
        const detail = await createResponse.text().catch(() => "");
        throw new Error(`GitLab merge request creation failed (${createResponse.status})${detail ? `: ${detail}` : ""}`);
      }

      const created = (await createResponse.json()) as GitlabMergeRequest;
      const mr = validateGitlabMergeRequest(created, "creation");
      return {
        url: mr.web_url,
        number: mr.iid,
        provider: "gitlab",
        created: true
      };
    },

    async markReady(input: MergeRequestReadyInput, token: string): Promise<void> {
      const projectId = encodeProjectId(input.repo.slug);
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      };
      const detailUrl = `https://gitlab.com/api/v4/projects/${projectId}/merge_requests/${input.number}`;

      const detailResponse = await fetchImpl(detailUrl, { headers });
      if (!detailResponse.ok) {
        throw new Error(`GitLab merge request lookup failed (${detailResponse.status})`);
      }
      const detail = (await detailResponse.json()) as GitlabMergeRequestDetail;
      if (input.expectedHeadRevision &&
          (detail.state !== "opened" || detail.diff_refs?.head_sha !== input.expectedHeadRevision)) {
        throw new Error("The GitLab merge request is no longer open at the reviewed revision.");
      }
      if (input.expectedUrl && detail.web_url !== input.expectedUrl) {
        throw new Error("The GitLab merge request does not match the recorded URL.");
      }
      const readyTitle = detail.title.replace(GITLAB_DRAFT_TITLE_PATTERN, "");
      if (readyTitle === detail.title) return;

      const updateResponse = await fetchImpl(detailUrl, {
        method: "PUT",
        headers,
        body: JSON.stringify({ title: readyTitle })
      });
      if (!updateResponse.ok) {
        const errorDetail = await updateResponse.text().catch(() => "");
        throw new Error(
          `GitLab merge request ready update failed (${updateResponse.status})${errorDetail ? `: ${errorDetail}` : ""}`
        );
      }
    },

    async getReviewSnapshot(input: MergeRequestReadyInput, token: string): Promise<MergeRequestReviewSnapshot> {
      const projectId = encodeProjectId(input.repo.slug);
      const headers = { Authorization: `Bearer ${token}` };
      const detailResponse = await fetchImpl(
        `https://gitlab.com/api/v4/projects/${projectId}/merge_requests/${input.number}`,
        { headers }
      );
      if (!detailResponse.ok) throw new Error(`GitLab merge request lookup failed (${detailResponse.status})`);
      const detail = await detailResponse.json() as GitlabMergeRequestDetail;
      if (!Number.isInteger(detail.iid) || typeof detail.web_url !== "string") {
        throw new Error("GitLab merge request returned invalid metadata");
      }

      if (detail.state !== "opened" && detail.state !== "merged" && detail.state !== "closed") {
        throw new Error("Invalid GitLab MR state");
      }
      if (input.onlyOpenReviews && detail.state !== "opened") {
        return {
          provider: "gitlab", number: input.number, url: detail.web_url, state: detail.state,
          draft: detail.draft ?? GITLAB_DRAFT_TITLE_PATTERN.test(detail.title),
          headRevision: detail.diff_refs?.head_sha ?? null, reviews: [], changesRequested: false,
          checkedAt: new Date().toISOString()
        };
      }
      const graphResponse = await fetchImpl("https://gitlab.com/api/graphql", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: `query MergeRequestReviewState($projectPath: ID!, $iid: String!) {
            project(fullPath: $projectPath) {
              mergeRequest(iid: $iid) {
                changeRequesters(first: 100) { nodes { id username } }
              }
            }
          }`,
          variables: { projectPath: input.repo.slug, iid: String(input.number) }
        })
      });
      if (!graphResponse.ok) throw new Error(`GitLab review state lookup failed (${graphResponse.status})`);
      const graph = await graphResponse.json() as {
        errors?: unknown[];
        data?: { project?: { mergeRequest?: { changeRequesters?: { nodes?: GitlabChangeRequester[] } } | null } | null };
      };
      const mr = graph.data?.project?.mergeRequest;
      if (graph.errors?.length || !mr || !Array.isArray(mr.changeRequesters?.nodes)) {
        throw new Error("GitLab review state returned invalid metadata");
      }
      const reviewers = mr.changeRequesters.nodes.filter((reviewer) => typeof reviewer.id === "string");
      const reviews: MergeRequestHumanReview[] = reviewers.map((reviewer) => ({
        id: null,
        reviewerId: reviewer.id,
        state: "changes_requested",
        revision: null,
        ...(reviewer.username ? { body: `Changes requested by @${reviewer.username}` } : {})
      }));
      if (input.includeUnattestedApprovals) {
        try {
          const approvalResponse = await fetchImpl(
            `https://gitlab.com/api/v4/projects/${projectId}/merge_requests/${input.number}/approvals`,
            { headers, redirect: "error", signal: AbortSignal.timeout(15000) }
          );
          if (approvalResponse.ok) {
            const approvals = await approvalResponse.json() as { approved_by?: Array<{ user?: { id?: number } }> };
            for (const approval of Array.isArray(approvals.approved_by) ? approvals.approved_by : []) {
              const id = approval.user?.id;
              if (Number.isSafeInteger(id) && !reviews.some(review => review.reviewerId === String(id))) {
                reviews.push({ id: null, reviewerId: String(id), state: "approved", revision: null });
              }
            }
          }
        } catch {
          // Approval evidence is optional and cannot attest to a revision.
        }
      }
      const state = detail.state === "merged" ? "merged" : detail.state === "opened" ? "open" : "closed";
      const draft = typeof detail.draft === "boolean" ? detail.draft : GITLAB_DRAFT_TITLE_PATTERN.test(detail.title);
      return {
        provider: "gitlab",
        number: input.number,
        url: detail.web_url,
        state,
        draft,
        headRevision: detail.diff_refs?.head_sha ?? null,
        ...(detail.target_branch && { targetBranch: detail.target_branch }),
        ...(state === "merged" && (detail.merge_commit_sha || detail.squash_commit_sha) && { mergeRevision: (detail.merge_commit_sha || detail.squash_commit_sha)! }),
        ...(state === "merged" && detail.merged_at && { mergedAt: detail.merged_at }),
        reviews,
        changesRequested: detail.detailed_merge_status === "requested_changes" || reviewers.length > 0,
        checkedAt: new Date().toISOString()
      };
    }
  };
}
