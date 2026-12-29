import { repositoryLink } from "./evidence.ts";
import type { RemoteRepoIdentity } from "./types.ts";

export interface DeliveryTarget { environment: string; check: string }
export interface Delivery {
  environment: string;
  state: "unknown" | "unavailable" | "replaced" | "failed" | "pending" | "deployed" | "validation failed" | "validated";
  id?: number;
  revision?: string;
  deployedAt?: string;
  validatedAt?: string;
  validationUrl?: string;
  replacementId?: number;
  url: string;
  check?: string;
}

export function deliveryTarget(value: DeliveryTarget): DeliveryTarget {
  const valid = (field: unknown) => typeof field === "string" && /^[\w./ -]{1,100}$/.test(field) && field.trim() === field && field.trim();
  if (!valid(value.environment) || (value.check !== "" && !valid(value.check))) throw Error("Invalid deployment environment or check.");
  return { environment: value.environment, check: value.check };
}

type Event = { id: number; sha: string; state?: string; status?: string; created_at: string; finished_at?: string;
  environment?: string | { name: string }; name?: string; context?: string; target_url?: string };
type CheckRun = { id: number; name: string; head_sha: string; status: string; conclusion: string | null;
  started_at: string | null; completed_at: string | null; html_url?: string };

function newest(a: Event, b: Event) {
  return Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id;
}

export async function readDelivery(repo: RemoteRepoIdentity, revision: string, target: DeliveryTarget,
  token: string, fetchImpl: typeof fetch): Promise<Delivery> {
  const github = repo.host === "github.com";
  const base = github ? "https://api.github.com/repos/" + repo.slug :
    "https://gitlab.com/api/v4/projects/" + encodeURIComponent(repo.slug);
  const environment = target.environment;
  const url = "https://" + repo.host + "/" + repo.slug + (github ? "/deployments" : "/-/environments");
  const output: Delivery = { environment, url, state: "unknown" };
  const signal = AbortSignal.timeout(15000);
  let reads = 0;
  async function get(path: string): Promise<Event[]> {
    if (++reads > 12) throw Error("Incomplete deployment history.");
    const response = await fetchImpl(base + path, { method: "GET", headers: { Authorization: "Bearer " + token },
      signal, redirect: "error" });
    if (!response.ok) throw Error("Delivery evidence unavailable.");
    const rows = await response.json();
    if (!Array.isArray(rows)) throw Error("Invalid evidence.");
    return rows;
  }
  async function deploymentStatuses(deployment: Event) {
    return github ? (await get("/deployments/" + deployment.id + "/statuses?per_page=100")).sort(newest) : [deployment];
  }
  try {
    const events = await get("/deployments?environment=" + encodeURIComponent(environment) + "&per_page=100" +
      (github ? "" : "&order_by=created_at&sort=desc"));
    const candidates = events.filter(d => (typeof d.environment === "string" ? d.environment : d.environment?.name) === environment &&
      !!d.sha && Number.isSafeInteger(d.id)).sort(newest);
    const deployment = candidates.find(d => d.sha === revision);
    if (!deployment || !deployment.sha || !Number.isSafeInteger(deployment.id)) return output;
    output.id = deployment.id;
    output.revision = deployment.sha;
    output.url = github ? url + "/" + deployment.id : "https://" + repo.host + "/" + repo.slug + "/-/deployments/" + deployment.id;
    const history = await deploymentStatuses(deployment);
    const event = history[0];
    const status = event?.state ?? event?.status;
    if (["error", "failure", "failed", "canceled"].includes(status ?? "")) return { ...output, state: "failed" };
    const success = history.find(entry => (entry.state ?? entry.status) === "success");
    if (success && (status === "success" || status === "inactive")) {
      // Deployment creation order prevents a late status on an older deployment from replacing a newer one.
      for (const newer of candidates.slice(0, candidates.indexOf(deployment))) {
        if (newer.id === deployment.id || newer.sha === revision) continue;
        const newerStatus = (await deploymentStatuses(newer))[0];
        if ((newerStatus?.state ?? newerStatus?.status) === "success")
          return { ...output, state: "replaced", replacementId: newer.id };
      }
    }
    if (status === "inactive") return output;
    if (!event || status !== "success") return { ...output, state: "pending" };
    output.deployedAt = event.finished_at ?? event.created_at;
    output.state = "deployed";
    if (!target.check) return output;
    output.check = [target.check, environment, deployment.id].join(":");
    const statuses = await get((github ? "/commits/" : "/repository/commits/") + revision + "/statuses?per_page=100");
    const check = statuses.filter(row => (github ? row.context : row.name) === output.check &&
      (github || row.sha === revision) && Date.parse(row.created_at) >= Date.parse(output.deployedAt!)).sort(newest)[0];
    let result = check?.state ?? check?.status;
    let validatedAt = check?.finished_at ?? check?.created_at;
    let validationUrl = repositoryLink(repo, check?.target_url);
    if (!check && github) {
      const response = await fetchImpl(base + "/commits/" + revision + "/check-runs?per_page=100", {
        method: "GET", headers: { Authorization: "Bearer " + token }, signal, redirect: "error"
      });
      if (!response.ok) throw Error("Delivery evidence unavailable.");
      const body = await response.json() as { check_runs?: CheckRun[] };
      const matching = body.check_runs?.filter(r => r.name === output.check && r.head_sha === revision &&
        (!r.started_at || Date.parse(r.started_at) >= Date.parse(output.deployedAt!))) ?? [];
      const run = matching.some(r => !r.started_at) ? undefined : matching
        .sort((a, b) => (Date.parse(b.started_at ?? "") || 0) - (Date.parse(a.started_at ?? "") || 0) || b.id - a.id)[0];
      if (run?.status === "completed" && run.started_at && run.completed_at) {
        result = run.conclusion ?? undefined;
        validatedAt = run.completed_at ?? undefined;
        validationUrl = repositoryLink(repo, run.html_url);
      }
    }
    if (result && ["success", "failed", "failure", "error", "timed_out", "cancelled", "canceled", "action_required", "startup_failure"].includes(result)) {
      if (validatedAt) output.validatedAt = validatedAt;
      if (validationUrl) output.validationUrl = validationUrl;
      output.state = result === "success" ? "validated" : "validation failed";
    }
    return output;
  } catch {
    return { ...output, state: "unavailable" };
  }
}
