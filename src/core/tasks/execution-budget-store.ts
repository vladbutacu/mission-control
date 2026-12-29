import { getProject } from "../projects/registry.ts";
import { readRunEvents } from "../runs/events.ts";
import { listAllRuns } from "./runs.ts";
import { updateTask } from "./store.ts";
import type { HarnessRun, HarnessTask } from "../types.ts";
import {
  admitBudget, budgetDeadline, effectiveBudget, recordBudgetUsage, type TaskExecutionBudgetState
} from "./execution-budget.ts";

async function usageForRun(root: string, run: HarnessRun): Promise<{ billing?: string; usd?: number }> {
  let usd: number | undefined;
  for (const event of await readRunEvents(root, run.id)) {
    if (event.type !== "usage" || typeof event.costUsd !== "number" || !Number.isFinite(event.costUsd) || event.costUsd < 0) continue;
    usd = event.usageMode !== "cumulative" ? (usd ?? 0) + event.costUsd : event.costUsd;
  }
  return { ...(run.metrics?.billing ? { billing: run.metrics.billing } : {}), ...(usd === undefined ? {} : { usd }) };
}

/** Resolve persisted usage before admission, including runs interrupted by a restart. */
export async function prepareBudgetAdmission(root: string, task: HarnessTask, run: HarnessRun, round: boolean) {
  const project = task.projectId ? await getProject(root, task.projectId) : undefined;
  const policy = effectiveBudget(project?.executionBudget, task.executionBudget);
  if (!policy) return { apply: (current: HarnessTask) => ({ task: current, reason: undefined, deadline: undefined }) };
  const pending = Object.entries(task.executionBudget?.runs ?? {}).filter(([, entry]) => !entry.billed);
  const runs = pending.length ? await listAllRuns(root) : [];
  const usage = await Promise.all(pending.map(async ([id]) => {
    const previous = runs.find(r => r.id === id && r.taskId === task.id);
    if (previous?.status === "running") return undefined;
    return { id, usage: previous ? await usageForRun(root, previous) : {} };
  }));
  return { apply: (current: HarnessTask) => {
    let state: TaskExecutionBudgetState | undefined = current.executionBudget;
    if (state && state.attempts === 0) state = { ...state, startedAt: Date.now() };
    if (state) for (const entry of usage) if (entry) state = recordBudgetUsage(state, entry.id, entry.usage);
    if (Object.values(state?.runs ?? {}).some(entry => !entry.billed)) {
      return { task: state ? { ...current, executionBudget: state } : current, reason: "An earlier execution budget run is still unsettled.", deadline: undefined };
    }
    const result = admitBudget(state, policy, { runId: run.id, round, now: Date.now() });
    return { task: { ...current, executionBudget: result.state }, reason: result.reason,
      deadline: result.allowed ? budgetDeadline(result.state, effectiveBudget(policy, result.state)!) : undefined };
  } };
}

export async function settleBudgetRun(root: string, taskId: string, run: HarnessRun): Promise<void> {
  const usage = await usageForRun(root, run);
  await updateTask(root, taskId, task => !task.executionBudget ? task : {
    ...task, executionBudget: recordBudgetUsage(task.executionBudget, run.id, usage)
  });
}
