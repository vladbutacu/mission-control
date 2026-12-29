import type { JobReview } from "../../shared/job-review.js";
import { stateDomains, type StateDomain, type StateScope } from "../../shared/state-scopes.js";
export type { StateScope } from "../../shared/state-scopes.js";

export function isStateScope(scope: unknown): scope is StateScope {
  return typeof scope === "string" && (
    scope === "all" || /^task:.+/.test(scope) || stateDomains.some(domain => domain === scope)
  );
}

export function scopedDomains(scopes: StateScope[]): StateDomain[] {
  return [...new Set(scopes.flatMap(scope => {
    if (scope.startsWith("task:")) return ["tasks" as const];
    return stateDomains.filter(domain => domain === scope);
  }))];
}

export function scopesForView(
  scopes: StateScope[], view: string, previous: JobReview[] = [], next: JobReview[] = []
): StateScope[] {
  // Task activity also fetches job reviews, including decisions made outside the dashboard.
  if (view === "task" && (previous.length !== next.length ||
    previous.some((review, i) => review.id !== next[i]?.id || review.projectId !== next[i]?.projectId))) {
    return unionScopes(scopes, ["chrome"]);
  }
  return view !== "task" && scopes.some(scope => scope.startsWith("task:"))
    ? unionScopes(scopes, ["tasks"])
    : scopes;
}

export function includesScope(scopes: StateScope[], target: StateScope): boolean {
  return scopes.includes("all") || scopes.includes(target);
}

export function includesTaskScope(scopes: StateScope[], taskId: string | null): boolean {
  if (!taskId) return false;
  return (
    includesScope(scopes, "tasks") ||
    includesScope(scopes, `task:${taskId}`) ||
    includesScope(scopes, `task:${taskId}:messages`)
  );
}

export function includesTaskActivityScope(scopes: StateScope[], taskId: string | null): boolean {
  if (!taskId) return false;
  return includesScope(scopes, `task:${taskId}:activity`);
}

export function unionScopes(existing: StateScope[], incoming: StateScope[]): StateScope[] {
  const set = new Set<StateScope>([...existing, ...incoming]);
  if (set.has("all")) return ["all"];
  return [...set];
}
