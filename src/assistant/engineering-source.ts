import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { tmpdir } from "node:os";
import { parse } from "yaml";
import { safeRootPath, withFileLock } from "../core/infra/fs.ts";
import { containedPath } from "../core/paths/contained.ts";
import { effectivePmStatus, isAwaitingOperator, isAwaitingReview, PM_STATUS_RANK } from "../core/tasks/status.ts";
import type { HarnessTask } from "../core/types.ts";
import { validateWorkflow, validateWorkflowId } from "../core/workflows/validate.ts";
import { getActiveSteps } from "../core/workflows/run.ts";
import { uuid } from "../shared/assistant-simulation.ts";
import { policyDigest } from "./inbox-policy.ts";

const manifest = {
  id: "engineering", version: 1, kinds: ["engineering-status"], mode: "snapshot", capabilities: ["read"],
} as const;

type Scope = { enrollment: string; resource: string; generation: number };
export type EngineeringGrant = Scope & { projectId: string; taskId: string; expiresAt: number };
type ReadRequest = Scope & { checkpoint?: string; page?: string; limit: number; deadlineMs: number };
type Reason = "denied" | "invalid" | "retry" | "reset";

function blocked(reason: Reason) {
  return { state: "blocked", reason } as const;
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function valid(request: ReadRequest) {
  return request && Object.getPrototypeOf(request) === Object.prototype &&
    Object.keys(request).every(key => ["enrollment", "resource", "generation", "limit", "deadlineMs", "checkpoint"].includes(key)) &&
    uuid(request.enrollment) && uuid(request.resource) && Number.isSafeInteger(request.generation) &&
    request.generation > 0 && request.limit === 1 && Number.isSafeInteger(request.deadlineMs) &&
    request.deadlineMs > 0 && request.deadlineMs <= 5000 && (!Object.hasOwn(request, "checkpoint") ||
      (typeof request.checkpoint === "string" && /^[a-f0-9]{64}$/.test(request.checkpoint)));
}

function authorized(grant: EngineeringGrant | null, request: Scope): grant is EngineeringGrant {
  return !!grant && grant.enrollment === request.enrollment && grant.resource === request.resource &&
    grant.generation === request.generation && Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now() &&
    [grant.projectId, grant.taskId].every(id => typeof id === "string" && !!id.trim() && !id.includes("*") &&
      id !== grant.enrollment && id !== grant.resource);
}

async function project(root: string, task: HarnessTask, grant: EngineeringGrant, signal: AbortSignal) {
  const run = task.workflowRun;
  if (!run || typeof run.workflowId !== "string") throw Error("Missing workflow");
  const id = validateWorkflowId(run.workflowId);
  const file = safeRootPath(root, `workflows/${id}.yml`);
  const workflow = validateWorkflow(parse(await readFile(file, { encoding: "utf8", signal })));
  const steps = getActiveSteps(workflow, run);
  const known = (step: string) => typeof step === "string" && Object.hasOwn(workflow.steps, step);
  if (workflow.id !== id || !Array.isArray(steps) || !steps.every(known) || !known(run.currentStepId) ||
      !Array.isArray(run.completedSteps) || !run.completedSteps.every(known) ||
      (!steps.length && (workflow.steps[run.currentStepId]?.kind !== "terminal" ||
        !run.completedSteps.includes(run.currentStepId)))) {
    throw Error("Invalid workflow frontier");
  }
  const status = task.upstream?.closedAt ? "done" : effectivePmStatus(task, workflow);
  if (typeof status !== "string" || !Object.hasOwn(PM_STATUS_RANK, status)) throw Error("Invalid status");
  const reason = status === "done" ? "closed" : isAwaitingOperator(task, workflow) ? "awaiting_operator"
    : isAwaitingReview(task, workflow) ? "awaiting_review" : "none";
  return { project: grant.enrollment, task: grant.resource, status, reason, workflowDigest: digest(workflow) } as const;
}

// Only the engineering host receives the store path and the private side of the grant.
export function engineeringSource(directory: string, current: () => EngineeringGrant | null, requiredWorkflow?: string) {
  const root = realpathSync(directory);
  const temporary = realpathSync(tmpdir());
  if (temporary === "/" || root === temporary || !containedPath(temporary, root)) throw Error("Disposable root required");
  function lookup() {
    try {
      return structuredClone(current());
    } catch {
      return null;
    }
  }
  const enrollment = lookup();
  let last: { revision: number; checkpoint: string } | undefined;

  async function read(input: ReadRequest, signal: AbortSignal) {
    if (!valid(input)) return blocked("invalid");
    const request = { ...input };
    const scope = lookup();
    // Renewal can change the expiry between reads. Keep the enrollment and revision floor pinned.
    if (!authorized(scope, request) || !enrollment ||
        !isDeepStrictEqual(scope, { ...enrollment, expiresAt: scope.expiresAt })) return blocked("denied");
    const deadline = performance.now() + request.deadlineMs;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(request.deadlineMs)]);
    const expired = () => stop.aborted || performance.now() >= deadline;
    if (expired()) return blocked("retry");
    // The usual task and workflow loaders can migrate files or flush pending events.
    const file = "data/state/tasks.json";
    try {
      const snapshot = await withFileLock(root, file, async () => {
        if (expired()) return blocked("retry");
        const rows: HarnessTask[] = JSON.parse(await readFile(safeRootPath(root, file), { encoding: "utf8", signal: stop }));
        const matches = rows.filter(task => task.id === scope.taskId);
        if (matches.length > 1) return blocked("invalid");
        const task = matches[0];
        if (!task || task.projectId !== scope.projectId) return blocked("denied");
        if (requiredWorkflow && task.workflowRun?.workflowId !== requiredWorkflow) return blocked("denied");
        const revision = Date.parse(task.updatedAt);
        if (!Number.isSafeInteger(revision) || new Date(revision).toISOString() !== task.updatedAt) return blocked("invalid");
        const payload = await project(root, task, scope, stop);
        if (!authorized(scope, request) || !isDeepStrictEqual(scope, lookup())) return blocked("denied");
        if (expired()) return blocked("retry");
        return { revision, payload };
      }, { maxAttempts: 1, retryDelayMs: 0 });
      if (!authorized(scope, request) || !isDeepStrictEqual(scope, lookup())) return blocked("denied");
      if (expired()) return blocked("retry");
      if ("state" in snapshot) return snapshot;
      const { revision, payload } = snapshot;
      const checkpoint = digest([policyDigest, manifest.version, scope.generation, scope.projectId, scope.taskId, revision, payload]);
      if ((request.checkpoint && request.checkpoint !== (last?.checkpoint ?? checkpoint)) ||
          (last && (revision < last.revision || (revision === last.revision && last.checkpoint !== checkpoint)))) {
        return blocked("reset");
      }
      last = { revision, checkpoint };
      const observedAt = new Date().toISOString();
      const item = { id: scope.resource, kind: "engineering-status", revision, observedAt,
        change: payload.status === "done" ? "remove" : "upsert", payload } as const;
      return { state: "complete" as const, items: [item], checkpoint, through: observedAt };
    } catch (error) {
      return blocked(expired() || (error instanceof Error && error.message.startsWith("Timed out acquiring lock"))
        ? "retry" : "invalid");
    }
  }

  return { manifest, read };
}
