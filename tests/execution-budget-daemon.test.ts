import { appendRunEvent, readRunEvents } from "../src/core/runs/events.ts";
import { aggregateUsageEvents } from "../src/core/runs/usage-aggregate.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { extendBudget, initialBudget } from "../src/core/tasks/execution-budget.ts";
import { prepareBudgetAdmission, settleBudgetRun } from "../src/core/tasks/execution-budget-store.ts";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { cleanRuns, createRun, listAllRuns, updateRun } from "../src/core/tasks/runs.ts";
import type { HarnessRun } from "../src/core/types.ts";
import { runTaskTurn } from "../src/daemon/processor.ts";
import type { AgentTurnResult } from "../src/runners/types.ts";
import { createWorkflowDaemonRoot } from "./helpers/workflow-daemon-helpers.ts";
import { rmRoot } from "./helpers/rm-root.ts";

let root: string;
beforeEach(async () => { root = await createWorkflowDaemonRoot(); });
afterEach(async () => { await rmRoot(root); });

async function taskWithBudget(policy: Parameters<typeof initialBudget>[0]) {
  const task = await createTask(root, { source: "manual", title: "Budget test", description: "Test", workflowId: "write-document" });
  return updateTask(root, task.id, current => ({ ...current, executionBudget: extendBudget(initialBudget(policy), policy, "Test policy", Date.now()) }));
}

it("serializes concurrent admissions and retains attempts after reloading the task", async () => {
  const task = await taskWithBudget({ attempts: 2, unknownCost: "allow" });
  const run = (id: string) => ({ id, taskId: task.id, metrics: { billing: "included" } }) as HarnessRun;
  const [a, b] = await Promise.all([
    prepareBudgetAdmission(root, task, run("a"), false), prepareBudgetAdmission(root, task, run("b"), false)
  ]);
  const results: Array<string | undefined> = [];
  await Promise.all([a, b].map(admission => updateTask(root, task.id, current => {
    const result = admission.apply(current);
    results.push(result.reason);
    return result.task;
  })));
  expect(results.filter(Boolean)).toHaveLength(1);
  const restored = (await getTask(root, task.id))!;
  expect(restored.executionBudget?.attempts).toBe(1);
  expect(Object.values(restored.executionBudget!.runs)).toEqual([{ billed: false }]);
});

it("aborts a live provider at the task deadline and retains the reason", async () => {
  const task = await taskWithBudget({ elapsedMs: 1000, attempts: 3, unknownCost: "allow" });
  let finish: (result: AgentTurnResult) => void = () => {};
  const runner = {
    agent: "claude" as const,
    runTurn: () => new Promise<AgentTurnResult>(resolve => { finish = resolve; }),
    abort: vi.fn(() => finish({ reply: "", command: "fake", rawLog: "", exitCode: 1 }))
  };
  const turn = await runTaskTurn(root, task.id, { runner, wait: true });
  expect(runner.abort).toHaveBeenCalledOnce();
  expect((await listAllRuns(root)).find(run => run.id === turn?.runId)).toMatchObject({
    status: "blocked", blockedReason: "Execution time budget exhausted."
  });
  const restored = (await getTask(root, task.id))!;
  expect(restored.executionBudget?.attempts).toBe(1);
  expect(Object.values(restored.executionBudget!.runs)).toEqual([{ billed: true }]);
});

it("does not finalize a running turn's usage when preparing a later admission", async () => {
  const task = await taskWithBudget({ attempts: 3, unknownCost: "block", meteredUsd: 2 });
  const first = await createRun(root, { taskId: task.id, status: "running" } as Omit<HarnessRun, "id">);
  const started = (await prepareBudgetAdmission(root, task, first, false)).apply(task).task;
  const next = { ...first, id: "next" };
  const pending = (await prepareBudgetAdmission(root, started, next, false)).apply(started);
  expect(pending.reason).toMatch(/unsettled/);
  expect(pending.task.executionBudget?.runs[first.id]?.billed).toBe(false);
  await updateRun(root, first.id, { status: "interrupted" });
  await updateTask(root, task.id, () => started);
  expect(await cleanRuns(root)).toEqual({ deleted: 0 });
  const resumed = (await prepareBudgetAdmission(root, started, next, false)).apply(started);
  expect(resumed.reason).toMatch(/unknown/i);
});

it("reserves both reviewer attempts atomically and charges cumulative cost independently", async () => {
  const task = await taskWithBudget({ attempts: 2, meteredUsd: 10, unknownCost: "block" });
  const run = { id: "team", taskId: task.id, metrics: { billing: "metered" } } as HarnessRun;
  const admission = await prepareBudgetAdmission(root, task, run, true, 2);
  const started = await updateTask(root, task.id, current => admission.apply(current).task);
  expect(started.executionBudget).toMatchObject({ attempts: 2, rounds: 1 });
  for (const reviewerRole of ["correctness", "test-coverage"] as const) {
    for (const costUsd of [0.25, 1]) await appendRunEvent(root, run.id, {
      type: "usage", reviewerRole, usageMode: "cumulative", costUsd, usage: { inputTokens: 10 },
    });
  }
  expect(aggregateUsageEvents(await readRunEvents(root, run.id)).inputTokens).toBe(20);
  await settleBudgetRun(root, task.id, run);
  expect((await getTask(root, task.id))?.executionBudget).toMatchObject({ meteredUsd: 2, unknownCost: false });
  const limited = await taskWithBudget({ attempts: 1, unknownCost: "allow" });
  const denied = await prepareBudgetAdmission(root, limited, { ...run, taskId: limited.id }, true, 2);
  expect(denied.apply(limited).reason).toMatch(/attempts/);
  expect(denied.apply(limited).task.executionBudget?.attempts).toBe(0);
});

it("preserves known spend but blocks unknown sibling cost", async () => {
  const task = await taskWithBudget({ meteredUsd: 10, unknownCost: "block" });
  const run = { id: "partial", taskId: task.id, metrics: { billing: "metered" } } as HarnessRun;
  const admission = await prepareBudgetAdmission(root, task, run, true, 2);
  await updateTask(root, task.id, current => admission.apply(current).task);
  await appendRunEvent(root, run.id, { type: "usage", reviewerRole: "correctness", costUsd: 1 });
  await settleBudgetRun(root, task.id, run);
  expect((await getTask(root, task.id))?.executionBudget).toMatchObject({ meteredUsd: 1, unknownCost: true });
});
