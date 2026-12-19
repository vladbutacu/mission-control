import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadAgentConfig, saveAgentConfig } from "../src/core/agents/config/store.ts";
import { listProviderConditions } from "../src/core/agents/provider-conditions.ts";
import { createTask, deleteTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { processNextApprovedTask } from "../src/daemon/processor.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { createWorkflowDaemonRoot } from "./helpers/workflow-daemon-helpers.ts";
import { rmRoot } from "./helpers/rm-root.ts";

describe("provider dispatch warnings", () => {
  let root: string;

  beforeEach(async () => {
    root = await createWorkflowDaemonRoot();
  });

  afterEach(async () => rmRoot(root));

  it("reports the best route rejected for execution mode and suppresses a disabled preferred tool", async () => {
    const config = await loadAgentConfig(root);
    await saveAgentConfig(root, {
      ...config,
      tools: config.tools.map((tool) => ({
        ...tool,
        enabled: tool.id === "opencode" || tool.id === "codex"
      })),
      pools: config.pools.map((pool) => ({
        ...pool,
        enabled: pool.toolId === "opencode" || pool.toolId === "codex",
        ...(pool.toolId === "opencode" ? { tier: "free" as const } : {}),
        ...(pool.toolId === "opencode" || pool.toolId === "codex" ? { intelligence: "advanced" as const } : {})
      }))
    });
    const task = await createTask(root, {
      title: "Route a read-only investigation",
      description: "Choose a provider for a technical investigation.",
      workflowId: "frontend-ui-change",
      source: "manual",
      links: []
    });
    await updateTask(root, task.id, (current) => ({
      ...current,
      workflowRun: {
        ...current.workflowRun!,
        currentStepId: "implementation_plan",
        completedSteps: ["ux_scope"]
      }
    }));
    const runner = new DeterministicAgentRunner("codex");
    runner.setReplies([
      "<proposed_plan>\n# Plan\nKeep this investigation read only.\n## Acceptance Criteria\nSelect a safe provider.\n## Verification\nThe dispatch record shows Codex.\n## Risks\nNone.\n## Reproduction\nRun the workflow step.\n## Root Cause\nNo safe route existed.\n## Evidence\nThe adapter rejects OpenCode read-only launch.\n## Affected Surface\nProvider routing.\n## Test Strategy\nInspect the routing warning.\n## Confidence\nhigh\n</proposed_plan>"
    ]);

    await processNextApprovedTask(root, {
      runner,
      installedToolIds: new Set(["opencode", "codex"]),
      wait: true
    });
    const current = await getTask(root, task.id);
    const conditions = await listProviderConditions(root);

    expect(current?.runId).toBeTruthy();
    expect(conditions.entries).toContainEqual(expect.objectContaining({
      reason: "preferred-tool-skipped",
      scope: { kind: "stage", toolId: "opencode", taskId: task.id, stageId: "implementation_plan" },
      state: "resolved",
      severity: "info"
    }));
    expect(conditions.entries.some((entry) => entry.scope.toolId === "kiro")).toBe(false);
  });

  it("keeps a blocked stage warning until its task is deleted and retains the history", async () => {
    const config = await loadAgentConfig(root);
    await saveAgentConfig(root, {
      ...config,
      tools: config.tools.map((tool) => ({ ...tool, enabled: false })),
      pools: config.pools.map((pool) => ({ ...pool, enabled: false }))
    });
    const task = await createTask(root, {
      title: "Blocked investigation",
      description: "No configured tool can satisfy the stage.",
      workflowId: "frontend-ui-change",
      source: "manual",
      links: []
    });
    await updateTask(root, task.id, (current) => ({
      ...current,
      workflowRun: {
        ...current.workflowRun!,
        currentStepId: "implementation_plan",
        completedSteps: ["ux_scope"]
      }
    }));

    await processNextApprovedTask(root, { runner: new DeterministicAgentRunner("codex"), wait: true });
    const conditions = await listProviderConditions(root);

    expect(conditions.entries).toContainEqual(expect.objectContaining({
      reason: "stage-blocked",
      scope: expect.objectContaining({ kind: "stage", taskId: task.id, stageId: "implementation_plan" }),
      severity: "critical",
      state: "open"
    }));
    const warning = conditions.entries.find(entry => entry.reason === "stage-blocked")!;
    await deleteTask(root, task.id);
    expect((await listProviderConditions(root)).entries.find(entry => entry.id === warning.id))
      .toMatchObject({ state: "resolved", summary: warning.summary });
  });
});
