import { parseRemoteRepoRef } from "../../connectors/repo-bind.ts";
import type { ForgeAccess } from "./resolve.ts";
import { hostToProviderId, resolveMergeRequestAuth, resolveRemoteRepo } from "./resolve.ts";
import type { MergeRequestProviderId, RemoteRepoIdentity } from "./types.ts";

export interface MergeRequestLink {
  provider: MergeRequestProviderId;
  url: string;
  number: number;
}

export type MergeRequestState = "open" | "merged" | "closed";

/** Categorized reason the merge state could not be determined. */
export type MergeStateFailureReason =
  | "no_remote"
  | "host_mismatch"
  | "auth_missing"
  | "api_error"
  | "network_error";

export type MergeRequestStateResult =
  | { state: MergeRequestState }
  | { state: null; reason: MergeStateFailureReason; detail?: string };

/** GitLab namespaces can have several groups before the repository. */
export function parseMergeRequestUrl(url: string): RemoteRepoIdentity | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  const match = parsed.hostname === "gitlab.com"
    ? /^(\/[^/]+(?:\/[^/]+)+)\/-\/merge_requests\/\d+(?:\/|$)/.exec(parsed.pathname)
    : /^(\/[^/]+\/[^/]+)\/pull\/\d+(?:\/|$)/.exec(parsed.pathname);
  return match?.[1] ? parseRemoteRepoRef(parsed.origin + match[1]) : null;
}

/** Human-readable description of a merge-state failure for sweep summaries. */
export function describeMergeFailure(reason: MergeStateFailureReason, detail?: string): string {
  switch (reason) {
    case "no_remote":
      return detail ? `no git remote at ${detail}` : "no git remote";
    case "host_mismatch":
      return "provider/host mismatch";
    case "auth_missing":
      return detail ? `${detail} auth missing` : "forge auth missing";
    case "api_error":
      return detail ? `forge API error (${detail})` : "forge API error";
    case "network_error":
      return "network error contacting forge";
  }
}

interface GithubPullStatus {
  state: string;
  merged?: boolean;
}

interface GitlabMergeRequestStatus {
  state: string;
}

export async function getMergeRequestState(options: ForgeAccess & {
  root: string;
  repoPath: string;
  url?: string;
  provider: MergeRequestProviderId;
  number: number;
}): Promise<MergeRequestStateResult> {
  // Prefer the stored merge-request URL for identity: it survives checkout
  // moves, worktrees, and runs on other machines. Fall back to the local remote
  // only when no URL is available.
  let repo: RemoteRepoIdentity | null = null;
  if (options.url) {
    repo = parseMergeRequestUrl(options.url);
  }
  if (!repo) {
    repo = await resolveRemoteRepo(options.repoPath);
  }
  if (!repo) {
    return { state: null, reason: "no_remote", detail: options.repoPath };
  }

  const providerId = hostToProviderId(repo.host);
  if (providerId !== options.provider) {
    return { state: null, reason: "host_mismatch" };
  }

  let token: string;
  let fetchImpl: typeof fetch;
  try {
    ({ token, fetchImpl } = await resolveMergeRequestAuth(options.root, providerId, repo, options));
  } catch {
    return { state: null, reason: "auth_missing", detail: providerId === "github" ? "GitHub" : "GitLab" };
  }

  try {
    if (providerId === "github") {
      const [owner, name] = repo.slug.split("/");
      if (!owner || !name) {
        return { state: null, reason: "no_remote", detail: options.repoPath };
      }
      const response = await fetchImpl(
        `https://api.github.com/repos/${owner}/${name}/pulls/${options.number}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json"
          }
        }
      );
      if (!response.ok) {
        return { state: null, reason: "api_error", detail: String(response.status) };
      }
      const pull = (await response.json()) as GithubPullStatus;
      if (pull.state === "open" && (pull.merged === undefined || pull.merged === false)) {
        return { state: "open" };
      }
      if (pull.state === "closed" && typeof pull.merged === "boolean") {
        return { state: pull.merged ? "merged" : "closed" };
      }
      return { state: null, reason: "api_error", detail: "Invalid GitHub PR state" };
    }

    const projectId = encodeURIComponent(repo.slug);
    const response = await fetchImpl(
      `https://gitlab.com/api/v4/projects/${projectId}/merge_requests/${options.number}`,
      {
        headers: {
          Authorization: `Bearer ${token}`
        }
      }
    );
    if (!response.ok) {
      return { state: null, reason: "api_error", detail: String(response.status) };
    }
    const mr = (await response.json()) as GitlabMergeRequestStatus;
    if (mr.state === "merged") return { state: "merged" };
    if (mr.state === "opened") return { state: "open" };
    if (mr.state === "closed") return { state: "closed" };
    return { state: null, reason: "api_error", detail: "Invalid GitLab MR state" };
  } catch {
    return { state: null, reason: "network_error" };
  }
}

interface GithubPullLink {
  number: number;
  html_url: string;
  state: string;
  merged: boolean;
}

interface GitlabMergeRequestLink {
  iid: number;
  web_url: string;
  state: string;
}

/**
 * Discover an open or merged PR/MR for a task branch when workflow metadata is missing.
 */
export async function findMergeRequestByBranch(options: ForgeAccess & {
  root: string;
  repoPath: string;
  branch: string;
}): Promise<MergeRequestLink | null> {
  const repo = await resolveRemoteRepo(options.repoPath);
  if (!repo) return null;

  const providerId = hostToProviderId(repo.host);
  const { token, fetchImpl } = await resolveMergeRequestAuth(options.root, providerId, repo, options);

  if (providerId === "github") {
    const [owner, name] = repo.slug.split("/");
    if (!owner || !name) return null;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json"
    };
    const head = `${owner}:${options.branch}`;
    const listUrl = `https://api.github.com/repos/${owner}/${name}/pulls?head=${encodeURIComponent(head)}&state=all`;
    const response = await fetchImpl(listUrl, { headers });
    if (!response.ok) return null;
    const pulls = (await response.json()) as GithubPullLink[];
    const match = pulls.find((pull) => pull.state === "open" || pull.merged) ?? pulls[0];
    if (!match) return null;
    return {
      provider: "github",
      url: match.html_url,
      number: match.number
    };
  }

  const projectId = encodeURIComponent(repo.slug);
  const headers = { Authorization: `Bearer ${token}` };
  const listUrl = `https://gitlab.com/api/v4/projects/${projectId}/merge_requests?source_branch=${encodeURIComponent(options.branch)}&state=all`;
  const response = await fetchImpl(listUrl, { headers });
  if (!response.ok) return null;
  const mergeRequests = (await response.json()) as GitlabMergeRequestLink[];
  const match =
    mergeRequests.find((mr) => mr.state === "opened" || mr.state === "merged") ?? mergeRequests[0];
  if (!match) return null;
  return {
    provider: "gitlab",
    url: match.web_url,
    number: match.iid
  };
}
