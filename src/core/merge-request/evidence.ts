import type { HarnessTask } from "../types.ts";
import type { MergeRequestReviewSnapshot, RemoteRepoIdentity } from "./types.ts";
import { verifiedChecks } from "./reviews.ts";

type Status = "passed" | "failed" | "skipped" | "pending" | "unavailable" | "superseded";
type Check = { name?: string; context?: string; status?: string; conclusion?: string; state?: string;
  head_sha?: string; sha?: string; ref?: string; id?: number; details_url?: string; target_url?: string; web_url?: string };

export interface Checks {
  state: Status;
  failures: string[];
  links?: (string | null)[];
  synthetic?: string;
}

export function summarizeReview(task: Pick<HarnessTask, "validatedAuthorRevision" | "automatedReviewRevision">,
  snapshot: MergeRequestReviewSnapshot): Record<"local" | "automated" | "human", Status> {
  const author = task.validatedAuthorRevision;
  const auto = task.automatedReviewRevision;
  const head = snapshot.headRevision;
  const current = snapshot.reviews.filter(r => head && r.revision === head);
  return {
    local: !author ? "unavailable" : author.revision !== head ? "superseded" :
      verifiedChecks(author.checks) ? "passed" : /nothing was validated|skipped/i.test(author.checks) ? "skipped" : "failed",
    automated: !auto ? "pending" : auto.revision !== head ? "superseded" : auto.decision === "approved" ? "passed" : "failed",
    human: current.some(r => r.state === "changes_requested") ? "failed" :
      snapshot.reviews.some(r => !r.revision) ? "unavailable" : current.length ? "passed" :
        snapshot.reviews.length ? "superseded" : snapshot.provider === "gitlab" ? "unavailable" : "pending"
  };
}

function status(check: Check): Status {
  const value = check.conclusion ?? check.state ?? check.status ?? "";
  if (["failure", "failed", "error", "cancelled", "canceled", "action_required", "timed_out", "startup_failure"].includes(value)) return "failed";
  if (["neutral", "skipped"].includes(value)) return "skipped";
  if (value === "success") return "passed";
  return "pending";
}

export function repositoryLink(repo: RemoteRepoIdentity, value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.origin !== `https://${repo.host}` || url.username || url.password ||
        !url.pathname.startsWith(`/${repo.slug}/`)) return null;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch { return null; }
}

export async function readChecks(repo: RemoteRepoIdentity, snapshot: MergeRequestReviewSnapshot, token: string,
  fetchImpl: typeof fetch): Promise<Checks> {
  const head = snapshot.headRevision;
  if (!head || !/^[a-f0-9]{40,64}$/i.test(head)) throw Error("Missing revision.");
  async function get(url: string, key?: "check_runs" | "statuses"): Promise<Check[]> {
    const response = await fetchImpl(url, { headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(15000) });
    if (response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0" && !response.ok) throw Error("Rate limited. Retry later.");
    if (!response.ok) throw Error("Check provider read access.");
    const body = await response.json();
    const rows = key ? body[key] : body;
    if (!Array.isArray(rows) || body.total_count > rows.length || response.headers.get("link")?.includes('rel="next"')) {
      throw Error("Incomplete provider checks.");
    }
    return rows;
  }
  let checks: Check[];
  let synthetic: string | undefined;
  if (snapshot.provider === "github") {
    const base = "https://api.github.com/repos/" + repo.slug + "/commits/" + head;
    const [runs, statuses] = await Promise.all([get(base + "/check-runs?per_page=100", "check_runs"),
      get(base + "/status?per_page=100", "statuses")]);
    checks = [...runs.filter(r => r.head_sha === head), ...statuses];
  } else {
    const base = "https://gitlab.com/api/v4/projects/" + encodeURIComponent(repo.slug);
    const pipelines = await get(base + "/merge_requests/" + snapshot.number + "/pipelines?per_page=100");
    synthetic = pipelines.find(p => p.ref === "refs/merge-requests/" + snapshot.number + "/merge")?.sha;
    checks = pipelines.filter(p => p.sha === head && !p.ref?.endsWith("/merge")).sort((a,b) => (b.id ?? 0) - (a.id ?? 0)).slice(0,1);
    const pipeline = checks[0];
    if (pipeline && status(pipeline) === "failed" && Number.isSafeInteger(pipeline.id)) {
      try {
        const jobs = await get(base + "/pipelines/" + pipeline.id + "/jobs?scope[]=failed&per_page=100");
        const failedJobs = jobs.filter(job => status(job) === "failed");
        if (failedJobs.length) checks = failedJobs;
      } catch {
        // The pipeline still establishes failure when job details cannot be read.
      }
    }
  }
  const failed = checks.filter(c => status(c) === "failed");
  const failures = failed.map(c => (c.name || c.context || "Pipeline " + c.id).slice(0,160));
  const links = failed.map(c => repositoryLink(repo, c.details_url ?? c.web_url ?? c.target_url));
  const states = checks.map(status);
  return { failures, ...(links.some(Boolean) && { links }), ...(synthetic && { synthetic }), state: failures.length ? "failed" : states.includes("pending") ? "pending" :
    states.includes("passed") ? "passed" : states.length ? "skipped" : "unavailable" };
}
