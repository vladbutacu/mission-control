import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import {
  formatStepNoRouteMessage,
  isRegisteredModelPool,
  resolveStepRouting
} from "../src/core/agents/stage-agents.ts";
import type { ModelPoolConfig } from "../src/core/agents/config/types.ts";
import { loadAgentConfig, saveAgentConfig, upsertModelPool } from "../src/core/agents/config/store.ts";
import { createServer } from "../src/server/app.ts";
import {
  clearTaskStageModelPoolOverride,
  createTask,
  setTaskStageAgentOverride,
  setTaskStageModelPoolOverride
} from "../src/core/tasks/tasks.ts";
import { resetWorkflowCache } from "../src/core/workflows/index.ts";
import { loadWorkflow, workflowFilePath } from "../src/core/workflows/cache.ts";
import { serializeWorkflow } from "../src/core/workflows/serialize.ts";
import { inspectStepRoutingDecision } from "../src/core/runs/routing-inspect.ts";
import { AgentCapacityError, requireStepAgent } from "../src/daemon/agent-turn.ts";
import { stubEnabledAgentToolsAsInstalled } from "./helpers/installed-agent-tools.ts";

function codexPool(overrides: Partial<ModelPoolConfig>): ModelPoolConfig {
  return {
    id: "codex-default",
    toolId: "codex",
    displayName: "Codex (default)",
    modelArgs: [],
    modelEnv: {},
    capabilities: ["author", "reviewer", "code", "plan", "review"],
    tier: "paid",
    usage: { kind: "usage-only", softThresholdPercent: 80 },
    usageSource: "none",
    enabled: true,
    builtin: false,
    ...overrides
  };
}

describe("task stage model pools", () => {
  let root: string;

  beforeEach(async () => {
    stubEnabledAgentToolsAsInstalled();
    root = await mkdtemp(path.join(tmpdir(), "harness-task-stage-models-"));
    resetWorkflowCache();
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    resetWorkflowCache();
    await rm(root, { recursive: true, force: true });
  });

  it("persists per-task stage model pool overrides", async () => {
    const task = await createTask(root, {
      title: "Override model",
      description: "Task-specific stage model pool.",
      source: "manual",
      links: []
    });
    const updated = await setTaskStageModelPoolOverride(root, task.id, "implement", "codex-default");
    expect(updated.stageModelPoolOverrides).toEqual({ implement: "codex-default" });
  });

  it("rejects an unknown model pool id", async () => {
    const task = await createTask(root, {
      title: "Bad model",
      description: "Unknown pool.",
      source: "manual",
      links: []
    });
    await expect(
      setTaskStageModelPoolOverride(root, task.id, "implement", "no-such-pool")
    ).rejects.toThrow(/not registered/);
  });

  it("clears per-task stage model pool overrides", async () => {
    const task = await createTask(root, {
      title: "Clear model",
      description: "Reset to optimizer default.",
      source: "manual",
      links: []
    });
    await setTaskStageModelPoolOverride(root, task.id, "implement", "codex-default");
    const cleared = await clearTaskStageModelPoolOverride(root, task.id, "implement");
    expect(cleared.stageModelPoolOverrides ?? {}).toEqual({});
  });

  it("isRegisteredModelPool is true for a configured pool and false otherwise", async () => {
    expect(await isRegisteredModelPool(root, "codex-default")).toBe(true);
    expect(await isRegisteredModelPool(root, "no-such-pool")).toBe(false);
  });

  it("resolveStepRouting honors a model pool override that matches the resolved tool", async () => {
    // Add a second codex pool so the optimizer would pick codex-default; the
    // override forcing codex-extra proves the branch ran.
    await upsertModelPool(root, codexPool({ id: "codex-extra", tier: "free" }));

    const routing = await resolveStepRouting(
      root,
      "code-feature",
      "implement",
      { implement: "codex" },
      { implement: "codex-extra" }
    );

    expect(routing?.modelPoolId).toBe("codex-extra");
    expect(routing?.toolId).toBe("codex");
    expect(routing?.source).toBe("pin");
  });

  it("resolveStepRouting fails when a cross-tool model pool override is pinned", async () => {
    const routing = await resolveStepRouting(
      root,
      "code-feature",
      "implement",
      { implement: "codex" },
      { implement: "claude-default" }
    );

    expect(routing).toBeNull();
  });

  it("formatStepNoRouteMessage explains a cross-tool model pool pin mismatch", async () => {
    const message = await formatStepNoRouteMessage(
      root,
      "code-feature",
      "implement",
      { implement: "codex" },
      { implement: "claude-default" }
    );
    expect(message).toMatch(/cannot run/i);
    expect(message).toMatch(/no enabled copy of model/);
  });

  it("resolveStepRouting excludes pools missing required vision on frontend review", async () => {
    await upsertModelPool(
      root,
      codexPool({
        id: "codex-no-vision",
        displayName: "Codex (no vision)",
        modelArgs: ["--model", "codex-mini"],
        tier: "free"
      })
    );

    const routing = await resolveStepRouting(root, "frontend-ui-change", "review");
    expect(routing?.modelPoolId).not.toBe("codex-no-vision");
  });

  it("resolveStepRouting fails when a same-tool pin is disabled", async () => {
    await upsertModelPool(root, codexPool({ id: "codex-disabled", enabled: false }));

    const routing = await resolveStepRouting(
      root,
      "code-feature",
      "implement",
      { implement: "codex" },
      { implement: "codex-disabled" }
    );

    expect(routing).toBeNull();
  });

  it("resolveStepRouting uses the optimizer for the preferred tool", async () => {
    const routing = await resolveStepRouting(root, "code-feature", "implement", {
      implement: "claude"
    });

    expect(routing?.toolId).toBe("claude");
    expect(routing?.source).toBe("preferred");
  });

  it("revalidates and persists a one-stage lower reasoning exception", async () => {
    const task = await createTask(root, {
      title: "Accept lower reasoning",
      description: "Allow a standard model for this plan stage.",
      source: "manual",
      workflowId: "code-feature",
      links: []
    });
    const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
    workflow.steps["plan"]!.minimumReasoningClass = "advanced";
    await writeFile(workflowFilePath(root, workflow.id), serializeWorkflow(workflow), "utf8");
    resetWorkflowCache();
    const config = await loadAgentConfig(root);
    await saveAgentConfig(root, {
      ...config,
      tools: config.tools.map((tool) => ({ ...tool, enabled: tool.id === "codex" })),
      pools: config.pools.map((pool) => ({ ...pool, enabled: false }))
    });
    await upsertModelPool(root, codexPool({
      id: "codex-standard",
      intelligence: "standard",
      tier: "free",
      enabled: true
    }));

    const response = await request(createServer({ root, testMode: true }))
      .post(`/api/tasks/${task.id}/stage-reasoning-exceptions/plan`)
      .send({ poolId: "codex-standard" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const accepted = response.body as typeof task;
    expect(accepted.stageReasoningExceptions?.["plan"]).toMatchObject({ modelPoolId: "codex-standard" });
    const routing = await resolveStepRouting(
      root, workflow.id, "plan", { plan: "codex" }, undefined, undefined, undefined,
      accepted.stageReasoningExceptions
    );
    expect(routing).toMatchObject({
      toolId: "codex", modelPoolId: "codex-standard", source: "quality-exception"
    });
  });

  it("keeps OpenCode out of the UX scope routing preview and selects Codex", async () => {
    const config = await loadAgentConfig(root);
    await saveAgentConfig(root, {
      ...config,
      tools: config.tools.map((tool) => ({
        ...tool, enabled: ["codex", "opencode"].includes(tool.id)
      })),
      pools: config.pools.map((pool) => ({
        ...pool,
        enabled: ["codex", "opencode"].includes(pool.toolId),
        ...(pool.toolId === "opencode" ? { tier: "free" as const } : {})
      }))
    });
    const task = await createTask(root, {
      title: "UX scope routing",
      description: "Preview safe planning route.",
      source: "manual",
      workflowId: "frontend-ui-change",
      links: []
    });

    const view = await inspectStepRoutingDecision(root, task, "ux_scope");

    expect(view?.decision?.harness).toBe("codex");
    expect(view?.decision?.rejected).toContainEqual(
      expect.objectContaining({ toolId: "opencode", reason: "unsupported-mode" })
    );
  });

  it("blocks the daemon before launch when only OpenCode lacks read-only support", async () => {
    const config = await loadAgentConfig(root);
    await saveAgentConfig(root, {
      ...config,
      tools: config.tools.map((tool) => ({ ...tool, enabled: tool.id === "opencode" })),
      pools: config.pools.map((pool) => ({ ...pool, enabled: pool.toolId === "opencode" }))
    });
    const task = await createTask(root, {
      title: "Unsafe UX scope route",
      description: "No safe planning provider is enabled.",
      source: "manual",
      workflowId: "frontend-ui-change",
      links: []
    });

    await expect(requireStepAgent(root, task, "ux_scope")).rejects.toMatchObject({
      constructor: AgentCapacityError
    });
  });

  it("returns a blocked routing explanation with eligible alternatives when no safe route exists", async () => {
    const config = await loadAgentConfig(root);
    await saveAgentConfig(root, {
      ...config,
      tools: config.tools.map((tool) => ({ ...tool, enabled: tool.id === "opencode" })),
      pools: config.pools.map((pool) => ({ ...pool, enabled: pool.toolId === "opencode" }))
    });
    const task = await createTask(root, {
      title: "Blocked routing preview",
      description: "Explain why the safe planning stage cannot launch.",
      source: "manual",
      workflowId: "frontend-ui-change",
      links: []
    });

    const view = await inspectStepRoutingDecision(root, task, "ux_scope");
    expect(view).toMatchObject({ blocked: { reason: expect.any(String), alternatives: [] } });

    const response = await request(createServer({ root, testMode: true }))
      .get(`/api/tasks/${task.id}/steps/ux_scope/routing`)
      .expect(200);
    expect(response.body.blocked).toMatchObject({ reason: view?.blocked?.reason, alternatives: [] });
  });

  it("includes lower-reasoning alternatives in a blocked routing view", async () => {
    const config = await loadAgentConfig(root);
    await saveAgentConfig(root, {
      ...config,
      tools: config.tools.map((tool) => ({ ...tool, enabled: tool.id === "codex" })),
      pools: config.pools.map((pool) => ({
        ...pool,
        enabled: pool.toolId === "codex",
        ...(pool.toolId === "codex" ? { intelligence: "standard" as const } : {})
      }))
    });
    const task = await createTask(root, {
      title: "Quality exception route",
      description: "Show the eligible lower-class alternative before operator approval.",
      source: "manual",
      workflowId: "frontend-ui-change",
      links: []
    });
    await setTaskStageAgentOverride(root, task.id, "implementation_plan", "codex");
    const pinned = await setTaskStageModelPoolOverride(root, task.id, "implementation_plan", "codex-default");

    const view = await inspectStepRoutingDecision(root, pinned, "implementation_plan");
    expect(view?.blocked?.reason).toContain("Pinned model pool");
    expect(view?.blocked?.alternatives).toContainEqual({ toolId: "codex", modelPoolId: "codex-default" });
  });

  it("sets and clears the model pool override over HTTP", async () => {
    const task = await createTask(root, {
      title: "HTTP model",
      description: "Route a model pin over HTTP.",
      source: "manual",
      links: []
    });
    await setTaskStageAgentOverride(root, task.id, "implement", "codex");
    const app = createServer({ root });

    const setResponse = await request(app)
      .post(`/api/tasks/${task.id}/stage-model-pools/implement`)
      .send({ poolId: "codex-default", acknowledgeWarnings: true });
    expect(setResponse.status).toBe(200);
    expect(setResponse.body.stageModelPoolOverrides).toEqual({ implement: "codex-default" });

    const clearResponse = await request(app)
      .delete(`/api/tasks/${task.id}/stage-model-pools/implement`);
    expect(clearResponse.status).toBe(200);
    expect(clearResponse.body.stageModelPoolOverrides).toBeUndefined();
  });

  it("rejects an unregistered model pool over HTTP", async () => {
    const task = await createTask(root, {
      title: "HTTP bad model",
      description: "Reject unknown pool over HTTP.",
      source: "manual",
      links: []
    });
    const app = createServer({ root });

    const rejected = await request(app)
      .post(`/api/tasks/${task.id}/stage-model-pools/implement`)
      .send({ poolId: "no-such-pool" });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toMatch(/not registered/i);
  });
});
