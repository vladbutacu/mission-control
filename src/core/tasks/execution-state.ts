import { TaskAttemptConflict } from "./errors.ts";
import { withFileLock } from "../infra/fs.ts";
import { spreadDefined } from "../infra/record.ts";
import type { HarnessTask, Resolution } from "../types.ts";
import { resolveComparison } from "./approval.ts";
import type { OperationalHistoryInput } from "./history.ts";
import { getTask, updateTask } from "./store.ts";

export function withIssueClosureLock<T>(root: string, taskId: string, operation: () => Promise<T>): Promise<T> {
  return withFileLock(root, `data/state/issue-closures/${taskId}`, operation, { maxAttempts: 1500 });
}

export function omitTaskKeys(task: HarnessTask, keys: Array<keyof HarnessTask>): HarnessTask {
  const next = { ...task };
  for (const key of keys) {
    delete next[key];
  }
  return next;
}

export interface TaskExecutionPatch {
  blockedReason?: string | null;
  pausedAt?: string | null;
  interruptedAt?: string | null;
  resolution?: Resolution | null;
  completedAt?: string | null;
  runId?: string | null;
}

export async function patchTaskExecution(
  root: string,
  taskId: string,
  patch: TaskExecutionPatch,
  updates: Partial<HarnessTask> = {},
  options?: {
    clear?: Array<keyof HarnessTask>;
    expectedRunId?: string | null;
    history?: (previous: HarnessTask, next: HarnessTask) => OperationalHistoryInput | undefined;
  }
): Promise<HarnessTask> {
  const updated = await updateTask(root, taskId, (task) => {
    if (options?.expectedRunId !== undefined && (task.resolution || (task.runId ?? null) !== options.expectedRunId)) throw new TaskAttemptConflict();
    const merged: HarnessTask = {
      ...omitTaskKeys(task, options?.clear ?? []),
      ...spreadDefined(updates as Record<string, unknown>),
      updatedAt: new Date().toISOString()
    };
    if (patch.blockedReason === null) delete merged.blockedReason;
    else if (patch.blockedReason !== undefined) merged.blockedReason = patch.blockedReason;
    if (patch.pausedAt === null) delete merged.pausedAt;
    else if (patch.pausedAt !== undefined) merged.pausedAt = patch.pausedAt;
    if (patch.interruptedAt === null) delete merged.interruptedAt;
    else if (patch.interruptedAt !== undefined) merged.interruptedAt = patch.interruptedAt;
    if (patch.resolution === null) delete merged.resolution;
    else if (patch.resolution !== undefined) merged.resolution = patch.resolution;
    if (patch.completedAt === null) delete merged.completedAt;
    else if (patch.completedAt !== undefined) merged.completedAt = patch.completedAt;
    if (patch.runId === null) delete merged.runId;
    else if (patch.runId !== undefined) merged.runId = patch.runId;
    return merged;
  }, { ...(options?.history ? { history: options.history } : {}) });
  if (updated.blockedReason) {
    const { captureOperationalError } = await import("../operations/error-ledger.ts");
    void captureOperationalError(root, {
      message: updated.blockedReason,
      taskId: updated.id,
      taskTitle: updated.title,
      taskSource: updated.source,
      ...(updated.runId !== undefined ? { runId: updated.runId } : {}),
      ...(updated.workflowRun?.currentStepId !== undefined
        ? { workflowStep: updated.workflowRun.currentStepId }
        : {})
    }).catch(() => {});
  }
  return updated;
}

export async function setTaskResolution(
  root: string,
  taskId: string,
  resolution: Resolution
): Promise<HarnessTask> {
  if (resolution === "cancelled") {
    return withIssueClosureLock(root, taskId, () => resolveExecution(root, taskId, resolution));
  }
  return resolveExecution(root, taskId, resolution);
}

async function resolveExecution(root: string, taskId: string, resolution: Resolution): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (task?.comparisonFingerprint) return resolveComparison(root, task, resolution, "operator");
  const { listAllRuns, updateRun } = await import("./runs.ts");
  const { abortInflightTurn } = await import("../../runtime/sessions.ts");
  abortInflightTurn(taskId);
  const completedAt = new Date().toISOString();
  const runs = await listAllRuns(root);
  for (const run of runs.filter((r) => r.taskId === taskId && r.status === "running")) {
    await updateRun(root, run.id, {
      status: "paused",
      completedAt,
      blockedReason: "Task resolved by operator"
    }).catch(() => {});
  }
  return patchTaskExecution(
    root,
    taskId,
    {
      resolution,
      completedAt: new Date().toISOString(),
      pausedAt: null,
      interruptedAt: null,
      blockedReason: null,
      runId: null
    },
    {},
    { clear: ["currentActivity"] }
  );
}
