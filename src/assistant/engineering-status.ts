import { reviewRequestsForTask } from "../core/tasks/review-identity.ts";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { safeRootPath, withFileLock, writeJsonFile } from "../core/infra/fs.ts";
import { projectBindingIdentity } from "../core/projects/binding-identity.ts";
import { withProjectRegistryLock, type ProjectRecord } from "../core/projects/registry.ts";
import { effectivePmStatus, isAwaitingOperator, isAwaitingReview, isTaskQueuedForApproval } from "../core/tasks/status.ts";
import { validateWorkflow, validateWorkflowId } from "../core/workflows/validate.ts";
import type { HarnessTask } from "../core/types.ts";
import type { EngineeringPreview, EngineeringSettings } from "../shared/assistant-engineering.ts";
import { dashboardOrigin } from "./service/viewer-origin.ts";

const grantsFile = "data/state/sam-project-access.json";
const projectsFile = "data/state/projects.json";
const tasksFile = "data/state/tasks.json";
const fields = ["Project and ticket titles", "Ticket status and reason", "Updated time and ticket links", "Counts of open, blocked and active tickets"];
type AccessPreview = EngineeringPreview & { identity: string; generation: string };
type Grant = { destination: string; owner: string; generation: string; projects: Record<string, string> };

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function identity(project: ProjectRecord) {
  if (!project || typeof project.id !== "string" || typeof project.name !== "string" ||
      typeof project.repoPath !== "string" || typeof project.createdAt !== "string" || !project.createdAt) throw Error("Invalid project");
  return projectBindingIdentity(project);
}
function label(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 160);
}
function blockedCategory(reason: string) {
  if (/dependenc|blocker/i.test(reason)) return "blocked_by_dependency";
  if (/budget|quota|spend|limit/i.test(reason)) return "execution_limit";
  if (/test|check|verification/i.test(reason)) return "verification_failed";
  if (/interrupt|cancel|stop/i.test(reason)) return "interrupted";
  return "blocked";
}
function pendingReview(task: HarnessTask) {
  return task.resolution === "completed" && reviewRequestsForTask(task).length > 0;
}
function timestamp(value: string) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function engineeringAccess(root: string, destination: string, owner = destination) {
  const path = (file: string) => safeRootPath(root, file);
  function grant(): Grant | null {
    try {
      const row = JSON.parse(readFileSync(path(grantsFile), "utf8")) as Grant;
      if (!row || row.owner !== owner || row.destination !== destination || typeof row.generation !== "string" || !row.projects ||
          typeof row.projects !== "object" || Array.isArray(row.projects)) return null;
      return row;
    } catch { return null; }
  }
  function generation() {
    const current = grant();
    if (!current) return "none";
    try {
      const rows = JSON.parse(readFileSync(path(projectsFile), "utf8")) as ProjectRecord[];
      if (!Array.isArray(rows)) return "unavailable";
      const identities = rows.filter(p => p.status === "active" && current.projects[p.id] === identity(p))
        .map(p => [p.id, identity(p)]).sort((a, b) => a[0]!.localeCompare(b[0]!));
      return identities.length ? hash([current.generation, identities]) : "none";
    } catch { return "unavailable"; }
  }
  async function projects() {
    const rows: unknown = JSON.parse(await readFile(path(projectsFile), "utf8"));
    if (!Array.isArray(rows) || new Set(rows.map(row => row?.id)).size !== rows.length) throw Error("Invalid projects");
    for (const row of rows) identity(row as ProjectRecord);
    return rows as ProjectRecord[];
  }
  async function initialize() {
    await withFileLock(root, grantsFile, async () => {
      if (!grant()) await writeJsonFile(root, grantsFile, { owner, destination, generation: randomUUID(), projects: {} });
    });
  }
  async function settings(): Promise<EngineeringSettings> {
    return withProjectRegistryLock(root, async () => {
      const current = grant();
      return { destination, projects: (await projects()).filter(p => p.status === "active").map(p => ({
        ref: p.id, name: label(p.name), granted: current?.projects[p.id] === identity(p),
      })) };
    });
  }
  async function preview(id: string) {
    return withProjectRegistryLock(root, async () => {
      const project = (await projects()).find(p => p.id === id && p.status === "active");
      if (!project) throw Error("Project unavailable");
      return { ref: id, name: label(project.name), destination, fields: [...fields],
        identity: identity(project), generation: generation() };
    });
  }
  async function confirm(preview: AccessPreview, valid = () => true) {
    await withFileLock(root, grantsFile, () => withProjectRegistryLock(root, async () => {
      const project = (await projects()).find(p => p.id === preview.ref && p.status === "active");
      const current = grant();
      if (!valid() || !project || !current || identity(project) !== preview.identity || preview.generation !== generation() ||
          preview.destination !== destination || preview.name !== label(project.name)) throw Error("Access preview changed");
      await writeJsonFile(root, grantsFile, { owner, generation: randomUUID(),
        destination, projects: { ...current.projects, [project.id]: identity(project) } });
    }));
  }
  async function revoke(id: string, valid = () => true) {
    await withFileLock(root, grantsFile, async () => {
      const current = grant();
      if (!valid() || !current) throw Error("Access unavailable");
      const next = { ...current.projects };
      delete next[id];
      await writeJsonFile(root, grantsFile, { owner, destination, generation: randomUUID(), projects: next });
    });
  }
  async function snapshot(dashboard: string, selected?: readonly string[], maximum?: number) {
    if (!dashboardOrigin(dashboard)) throw Error("Invalid dashboard");
    const observedAt = new Date().toISOString();
    const initial = generation();
    const current = grant();
    if (!current) return { observedAt, projects: [] };
    const result = await withProjectRegistryLock(root, async () => {
      const allowed = (await projects()).filter(p => (!selected || selected.includes(p.id)) && p.status === "active" && current.projects[p.id] === identity(p));
      if (!allowed.length) return [];
      let tasks: HarnessTask[];
      try {
        tasks = await withFileLock(root, tasksFile, async () => {
          const value: unknown = JSON.parse(await readFile(path(tasksFile), "utf8"));
          if (!Array.isArray(value)) throw Error("Invalid tasks");
          return value as HarnessTask[];
        }, { maxAttempts: 1, retryDelayMs: 0 });
      } catch {
        return allowed.map(p => ({ name: label(p.name), state: "unavailable" as const }));
      }
      if (maximum !== undefined) {
        const scope = new Set(allowed.map(p => p.id));
        let count = 0;
        for (const task of tasks) {
          if (task?.projectId && scope.has(task.projectId) && (pendingReview(task) || (!task.resolution && !task.upstream?.closedAt)) && ++count > maximum)
            throw Error("Ticket limit exceeded");
        }
      }
      const workflows = new Map<string, ReturnType<typeof validateWorkflow>>();
      async function workflow(task: HarnessTask) {
        const id = validateWorkflowId(task.workflowRun?.workflowId ?? "");
        let value = workflows.get(id);
        if (!value) {
          value = validateWorkflow(parse(await readFile(path("workflows/" + id + ".yml"), "utf8")));
          if (value.id !== id) throw Error("Invalid workflow");
          workflows.set(id, value);
        }
        return value;
      }
      return Promise.all(allowed.map(async project => {
        try {
          const tickets = [];
          const seen = new Set<string>();
          for (const task of tasks.filter(t => t?.projectId === project.id)) {
            if (typeof task.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(task.id) || seen.has(task.id) ||
                typeof task.title !== "string" || !timestamp(task.updatedAt)) throw Error("Invalid task");
            seen.add(task.id);
            if (pendingReview(task)) {
              tickets.push({ title: label(task.title), reason: "awaiting_review", updatedAt: task.updatedAt,
                url: dashboard + "/#/task/" + task.id });
              continue;
            }
            if (maximum !== undefined && (task.resolution || task.upstream?.closedAt)) continue;
            const flow = task.workflowRun ? await workflow(task) : undefined;
            if (task.resolution || task.upstream?.closedAt || (flow && effectivePmStatus(task, flow) === "done")) continue;
            const reason = task.blockedReason ? blockedCategory(task.blockedReason) : task.pausedAt || task.interruptedAt ? "paused"
              : flow && isTaskQueuedForApproval(task, flow) ? "awaiting_approval"
              : flow && isAwaitingOperator(task, flow) ? "awaiting_operator"
              : flow && isAwaitingReview(task, flow) ? "awaiting_review"
              : task.runId ? "active" : "open";
            tickets.push({ title: label(task.title), reason, updatedAt: task.updatedAt,
              url: dashboard + "/#/task/" + task.id });
          }
          return { name: label(project.name), state: "current" as const, tickets,
            blocked: tickets.filter(t => ["blocked", "blocked_by_dependency", "execution_limit", "verification_failed", "interrupted"].includes(t.reason)).length,
            active: tickets.filter(t => t.reason === "active").length, open: tickets.length };
        } catch { return { name: label(project.name), state: "unavailable" as const }; }
      }));
    });
    if (generation() !== initial) throw Error("Access changed");
    return { observedAt, projects: result };
  }
  return { initialize, generation, settings, preview, confirm, revoke, snapshot };
}
