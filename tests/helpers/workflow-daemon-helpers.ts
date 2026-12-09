import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { AgentRunner, AgentTurnRequest, AgentTurnResult } from "../../src/runners/types.ts";
import { ensureHarnessRepository } from "../../src/core/bootstrap/repository.ts";
import { loadAgentConfig, saveAgentConfig } from "../../src/core/agents/config/store.ts";
import { setStageAgentOverride } from "../../src/core/agents/stage-agents.ts";
import { getTask, updateTask } from "../../src/core/tasks/tasks.ts";
import { loadWorkflow } from "../../src/core/workflows/index.ts";
import { resolveReviewPolicy } from "../../src/core/workflows/review-policy.ts";

export const execFileAsync = promisify(execFile);

export class BlockingRunner implements AgentRunner {
  agent = "claude" as const;

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    request.onOutput?.(`started ${request.task.id}\n`);
    await new Promise(() => {});
    throw new Error("unreachable");
  }

  abort(): void {
    /* no-op */
  }
}

export async function waitForTask(
  root: string,
  taskId: string,
  predicate: (task: NonNullable<Awaited<ReturnType<typeof getTask>>>) => boolean,
  timeoutMs = 3000
): Promise<Awaited<ReturnType<typeof getTask>>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const task = await getTask(root, taskId);
    if (task && predicate(task)) return task;
    if (Date.now() >= deadline) return task;
    await new Promise((r) => setTimeout(r, 20));
  }
}

export async function createWorkflowDaemonRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "harness-wf-daemon-"));
  await ensureHarnessRepository(root);
  const config = await loadAgentConfig(root);
  await saveAgentConfig(root, {
    ...config,
    pools: config.pools.map((pool) => ["codex", "claude"].includes(pool.toolId)
      ? {
          ...pool,
          reasoningClass: "advanced",
          effortSettings: { kind: "configurable" },
          cost: "free",
          features: ["tool-use", "large-context", "vision"]
        }
      : pool)
  });
  await setStageAgentOverride(root, "implement", "codex", "code-feature");
  await setStageAgentOverride(root, "review", "claude", "code-feature");
  return root;
}

export async function persistLegacyWorkflowRun(root: string, taskId: string): Promise<void> {
  await updateTask(root, taskId, (task) => {
    const { executionPolicy: _execution, reviewPolicy: _review, ...workflowRun } = task.workflowRun!;
    return { ...task, workflowRun: { ...workflowRun, workflowId: workflowRun.workflowId.replace(/-v[23]$/, "") } };
  });
}

export async function persistPublishBeforeReview(root: string, taskId: string): Promise<void> {
  const task = (await getTask(root, taskId))!;
  const workflowId = task.workflowRun!.workflowId.replace(/-v[23]$/, "");
  const workflow = await loadWorkflow(root, workflowId);
  await updateTask(root, taskId, (task) => {
    const { reviewPolicy: _old, ...workflowRun } = task.workflowRun!;
    const policy = workflowRun.executionPolicy && resolveReviewPolicy(workflow, workflowRun.executionPolicy);
    return { ...task, workflowRun: { ...workflowRun, workflowId, ...(policy ? { reviewPolicy: policy } : {}) } };
  });
}
