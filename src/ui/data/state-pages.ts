import type { StateDomain, StatePage } from "../../shared/state-scopes.js";
import type { AppState } from "@ui/app/types.js";
import { api } from "./api.js";

const fields: Record<StateDomain, (keyof AppState)[]> = {
  tasks: ["tasks", "activityThresholds", "jobReviews", "inflightTaskIds", "interactiveSessions"],
  chrome: ["projects", "inflightTaskIds", "interactiveSessions"],
  runs: ["runs", "autonomyJobs"],
  autonomy: ["autonomyJobs"],
  memory: ["memoryPages"],
  connectors: ["connectors"],
  intake: ["intakeSession"],
  settings: [
    "projects", "workflows", "workflow", "stageAgentOverrides", "stageModelPoolOverrides",
    "ambiguousStageAgentOverrides", "ambiguousStageModelPoolOverrides", "editors",
    "activityThresholds", "settings", "agents", "agentConfig", "agentUsageSnapshots",
    "agentExtensions", "backupSchedule"
  ]
};

export function domainsOverlap(active: StateDomain[], pending: StateDomain[]): boolean {
  const keys = new Set(active.flatMap(domain => fields[domain]));
  return pending.some(domain => fields[domain].some(key => keys.has(key)));
}

const arrays = new Set<keyof AppState>([
  "tasks", "jobReviews", "runs", "inflightTaskIds", "interactiveSessions", "projects", "agents",
  "workflows", "autonomyJobs", "memoryPages", "editors"
]);

export async function readStatePages(domains: StateDomain[], signal: AbortSignal, needWorkflows = false) {
  const keys = new Set(domains.flatMap(domain => fields[domain]));
  const patch: Partial<AppState> = {};
  const seen = new Set<string>();
  let snapshot: string | undefined;
  let query = new URLSearchParams(domains.map(domain => ["scope", domain]));
  for (let part = 0; part < 10000; part++) {
    const page: StatePage<AppState> | null = await api<StatePage<AppState>>(
      `/api/state/scopes?${query}`, { signal }
    );
    signal.throwIfAborted();
    if (!page || typeof page.snapshot !== "string" || !page.snapshot || page.part !== part ||
        (part && page.snapshot !== snapshot) || !page.data || typeof page.data !== "object" ||
        Array.isArray(page.data)) throw new Error("Invalid state page");
    snapshot = page.snapshot;
    if (!part && ((keys.has("connectors") && !page.data.connectors) ||
        (keys.has("settings") && !page.data.settings))) throw new Error("Missing state domain");
    if (part && ![...keys].some(key => arrays.has(key) && Array.isArray(page.data[key]))) {
      throw new Error("Missing state continuation");
    }
    for (const key of keys) {
      const value = page.data[key];
      if (arrays.has(key)) {
        if (key === "jobReviews" && value === undefined) continue;
        if (part && value === undefined) continue;
        if (!Array.isArray(value)) throw new Error("Missing state array");
        if (!part) Object.assign(patch, { [key]: value });
        else (patch[key] as unknown[]).push(...value);
      } else if (!part && value !== undefined) {
        Object.assign(patch, { [key]: value });
      }
    }
    const cursor = page.next;
    if (cursor === null) {
      if (needWorkflows && patch.tasks?.length && !patch.workflows) {
        const workflows = await api<AppState["workflows"]>("/api/workflows", { signal });
        signal.throwIfAborted();
        if (!Array.isArray(workflows)) throw new Error("Missing workflows");
        patch.workflows = workflows;
      }
      return (current: AppState, ready: StateDomain[]): AppState => {
        const next = { ...current };
        if (ready.includes("tasks") && !next.workflows && patch.workflows) next.workflows = patch.workflows;
        for (const key of ready.flatMap(domain => fields[domain])) {
          if (Object.hasOwn(patch, key)) Object.assign(next, { [key]: patch[key] });
          else delete next[key];
        }
        return next;
      };
    }
    if (typeof cursor !== "string" || !cursor || cursor.length > 128 || seen.has(cursor)) throw new Error("Invalid state cursor");
    seen.add(cursor);
    query = new URLSearchParams({ cursor });
  }
  throw new Error("Too many state pages");
}
