import type {
  MergeRequestInput,
  MergeRequestHumanReview,
  MergeRequestProvider,
  MergeRequestReadyInput,
  MergeRequestReviewSnapshot,
  MergeRequestResult
} from "./types.ts";

type FetchLike = typeof fetch;

interface GithubPull {
  number: number;
  html_url: string;
}

interface GithubPullDetail {
  number: number;
  draft: boolean;
  node_id: string;
  html_url: string;
  state: string;
  head?: { sha?: string };
}

interface GithubPullReview {
  id: number;
  state: string;
  commit_id?: string;
  submitted_at?: string | null;
  body?: string;
  user?: { id?: number; login?: string; type?: string } | null;
}

function normalizedGithubReviews(raw: GithubPullReview[]): MergeRequestHumanReview[] {
  const latestByReviewer = new Map<string, MergeRequestHumanReview>();
  for (const review of raw) {
    const reviewerId = review.user?.id;
    if (!Number.isInteger(reviewerId) || review.user?.type === "Bot") continue;
    const state = review.state.toUpperCase();
    if (state !== "APPROVED" && state !== "CHANGES_REQUESTED") continue;
    const normalized: MergeRequestHumanReview = {
      id: String(review.id),
      reviewerId: String(reviewerId),
      state: state === "APPROVED" ? "approved" : "changes_requested",
      revision: review.commit_id ?? null,
      ...(review.submitted_at ? { submittedAt: review.submitted_at } : {}),
      ...(review.body ? { body: review.body } : {})
    };
    latestByReviewer.set(String(reviewerId), normalized);
  }
  return [...latestByReviewer.values()];
}

async function fetchAllGithubReviews(
  fetchImpl: FetchLike,
  initialUrl: string,
  headers: Record<string, string>
): Promise<GithubPullReview[]> {
  const reviews: GithubPullReview[] = [];
  const visited = new Set<string>();
  let url: string | null = initialUrl;
  while (url && !visited.has(url)) {
    if (visited.size >= 100) throw new Error("GitHub pull request reviews exceeded the pagination limit");
    visited.add(url);
    const response: Response = await fetchImpl(url, { headers });
    if (!response.ok) throw new Error(`GitHub pull request reviews lookup failed (${response.status})`);
    const page = await response.json() as unknown;
    if (!Array.isArray(page)) throw new Error("GitHub pull request reviews returned invalid data");
    reviews.push(...page as GithubPullReview[]);
    const nextLink: string | undefined = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/i)?.[1];
    if (!nextLink) {
      url = null;
      continue;
    }
    const parsed: URL = new URL(nextLink, url);
    if (parsed.origin !== "https://api.github.com") throw new Error("GitHub pull request reviews returned an invalid pagination link");
    url = parsed.toString();
  }
  return reviews;
}

function validateGithubPull(pull: GithubPull, context: string): GithubPull {
  if (!Number.isInteger(pull.number) || typeof pull.html_url !== "string" || pull.html_url.trim() === "") {
    throw new Error(`GitHub pull request ${context} returned invalid metadata`);
  }
  return pull;
}

export function createGithubMergeRequestProvider(fetchImpl: FetchLike = fetch): MergeRequestProvider {
  return {
    id: "github",
    async createMergeRequest(input: MergeRequestInput, token: string): Promise<MergeRequestResult> {
      const [owner, repo] = input.repo.slug.split("/");
      if (!owner || !repo) {
        throw new Error(`Invalid GitHub repo slug: ${input.repo.slug}`);
      }

      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json"
      };

      const head = `${owner}:${input.sourceBranch}`;
      const listUrl = `https://api.github.com/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(head)}&state=open`;
      const listResponse = await fetchImpl(listUrl, { headers });
      if (!listResponse.ok) {
        throw new Error(`GitHub pull request lookup failed (${listResponse.status})`);
      }
      const existing = (await listResponse.json()) as GithubPull[];
      if (existing.length > 0 && existing[0]) {
        const pull = validateGithubPull(existing[0], "lookup");
        return {
          url: pull.html_url,
          number: pull.number,
          provider: "github",
          created: false
        };
      }

      // Opened as draft: the harness marks the PR ready for review only at the
      // final handoff, after review accepts the work.
      const createResponse = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/pulls`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: input.title,
          body: input.description,
          head: input.sourceBranch,
          base: input.targetBranch,
          draft: true
        })
      });

      if (createResponse.status === 422) {
        const retry = await fetchImpl(listUrl, { headers });
        if (retry.ok) {
          const retryExisting = (await retry.json()) as GithubPull[];
          if (retryExisting.length > 0 && retryExisting[0]) {
            const pull = validateGithubPull(retryExisting[0], "lookup");
            return {
              url: pull.html_url,
              number: pull.number,
              provider: "github",
              created: false
            };
          }
        }
      }

      if (!createResponse.ok) {
        const detail = await createResponse.text().catch(() => "");
        throw new Error(`GitHub pull request creation failed (${createResponse.status})${detail ? `: ${detail}` : ""}`);
      }

      const created = (await createResponse.json()) as GithubPull;
      const pull = validateGithubPull(created, "creation");
      return {
        url: pull.html_url,
        number: pull.number,
        provider: "github",
        created: true
      };
    },

    async markReady(input: MergeRequestReadyInput, token: string): Promise<void> {
      const [owner, repo] = input.repo.slug.split("/");
      if (!owner || !repo) {
        throw new Error(`Invalid GitHub repo slug: ${input.repo.slug}`);
      }

      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json"
      };

      // "Ready for review" has no REST endpoint; we need the PR's node id for the
      // GraphQL mutation, and we skip the mutation entirely when it is already ready.
      const detailResponse = await fetchImpl(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${input.number}`,
        { headers }
      );
      if (!detailResponse.ok) {
        throw new Error(`GitHub pull request lookup failed (${detailResponse.status})`);
      }
      const detail = (await detailResponse.json()) as GithubPullDetail;
      if (input.expectedHeadRevision && (detail.state !== "open" || detail.head?.sha !== input.expectedHeadRevision)) {
        throw new Error("The GitHub pull request is no longer open at the reviewed revision.");
      }
      if (input.expectedUrl && detail.html_url !== input.expectedUrl) {
        throw new Error("The GitHub pull request does not match the recorded URL.");
      }
      if (!detail.draft) return;

      const mutation = `
        mutation MarkPullRequestReadyForReview($pullRequestId: ID!) {
          markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
            pullRequest { id }
          }
        }`;
      const graphqlResponse = await fetchImpl("https://api.github.com/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ query: mutation, variables: { pullRequestId: detail.node_id } })
      });
      if (!graphqlResponse.ok) {
        const errorDetail = await graphqlResponse.text().catch(() => "");
        throw new Error(
          `GitHub ready-for-review failed (${graphqlResponse.status})${errorDetail ? `: ${errorDetail}` : ""}`
        );
      }
    },

    async getReviewSnapshot(input: MergeRequestReadyInput, token: string): Promise<MergeRequestReviewSnapshot> {
      const [owner, repo] = input.repo.slug.split("/");
      if (!owner || !repo) throw new Error(`Invalid GitHub repo slug: ${input.repo.slug}`);
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json"
      };
      const base = `https://api.github.com/repos/${owner}/${repo}/pulls/${input.number}`;
      const detailResponse = await fetchImpl(base, { headers });
      if (!detailResponse.ok) throw new Error(`GitHub pull request lookup failed (${detailResponse.status})`);
      const detail = await detailResponse.json() as GithubPullDetail & {
        merged?: boolean; base?: { ref?: string }; merge_commit_sha?: string; merged_at?: string | null;
      };
      if ((detail.merged && detail.state !== "closed") || (detail.merged !== undefined && typeof detail.merged !== "boolean") ||
          (detail.state !== "open" && detail.state !== "closed")) {
        throw new Error("Invalid GitHub PR state");
      }
      const reviews = detail.state === "closed" && input.onlyOpenReviews ? []
        : await fetchAllGithubReviews(fetchImpl, `${base}/reviews?per_page=100`, headers);
      const normalizedState = detail.merged ? "merged" : detail.state === "open" ? "open" : "closed";
      const humanReviews = normalizedGithubReviews(reviews);
      return {
        provider: "github",
        number: input.number,
        url: detail.html_url,
        state: normalizedState,
        draft: detail.draft,
        headRevision: detail.head?.sha ?? null,
        ...(detail.base?.ref && { targetBranch: detail.base.ref }),
        ...(detail.merged && detail.merge_commit_sha && { mergeRevision: detail.merge_commit_sha }),
        ...(detail.merged && detail.merged_at && { mergedAt: detail.merged_at }),
        reviews: humanReviews,
        changesRequested: humanReviews.some((review) => review.state === "changes_requested"),
        checkedAt: new Date().toISOString()
      };
    }
  };
}
