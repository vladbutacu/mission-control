import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";
import { stubEnabledAgentToolsAsInstalled } from "./helpers/installed-agent-tools.ts";

describe("AI preferences", () => {
  let root: string;
  beforeEach(async () => {
    stubEnabledAgentToolsAsInstalled();
    root = await mkdtemp(path.join(tmpdir(), "harness-ai-preferences-"));
    await ensureHarnessRepository(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("persists an intake tool, model and effort independently of defaults and clears them", async () => {
    const api = request(createServer({ root }));
    await api.patch("/api/settings").send({ defaultAgent: "claude" }).expect(200);
    await api.put("/api/settings/ai/intake").send({
      toolId: "codex", modelPoolId: "codex-default", effort: "high"
    }).expect(200);
    const { body } = await api.get("/api/state").expect(200);
    expect(body.settings.defaultAgent).toBe("claude");
    expect(body.settings.aiPreferences.intake).toEqual({
      toolId: "codex", modelPoolId: "codex-default", effort: "high"
    });
    const cleared = await api.put("/api/settings/ai/intake").send({}).expect(200);
    expect(cleared.body.aiPreferences?.intake).toBeUndefined();
  });

  it("validates the selected tool against its model and effort", async () => {
    const api = request(createServer({ root }));
    await api.put("/api/settings/ai/intake").send({
      toolId: "claude", modelPoolId: "codex-default"
    }).expect(400);
    await api.put("/api/settings/ai/intake").send({ toolId: "grok", effort: "high" }).expect(400);
    await api.put("/api/settings/ai/intake").send({ effort: "fast" }).expect(400);
    await api.put("/api/settings/ai/intake").send({ toolId: "unknown" }).expect(400);
  });
  it("does not inherit a frontier app default for intake", async () => {
    const api = request(createServer({ root }));
    await api.patch("/api/settings").send({ defaultAgent: "claude" }).expect(200);
    await api.put("/api/settings/ai/default").send({ modelPoolId: "claude-fable-5" }).expect(200);
    const { resolveOperationLaunch } = await import("../src/core/agents/config/operation-launch.ts");
    expect((await resolveOperationLaunch(root, "intake")).pool.id).toBe("claude-haiku-4-5-20251001");
    await api.put("/api/settings/ai/light").send({ toolId: "codex", modelPoolId: "codex-default" }).expect(200);
    await api.put("/api/settings/ai/intake").send({ toolId: "claude" }).expect(200);
    expect((await resolveOperationLaunch(root, "intake")).pool.id).toBe("claude-haiku-4-5-20251001");
  });

  it("uses a compatible app model default for a workflow step", async () => {
    const api = request(createServer({ root }));
    const { resolveStepRouting } = await import("../src/core/agents/stage-agents.ts");
    const { loadAgentConfig, upsertModelPool } = await import("../src/core/agents/config/store.ts");
    const pool = (await loadAgentConfig(root)).pools.find(p => p.id === "codex-default")!;
    await upsertModelPool(root, { ...pool, intelligence: "advanced" });
    await api.patch("/api/settings").send({ defaultAgent: "codex" }).expect(200);
    await api.put("/api/settings/ai/default").send({ modelPoolId: "codex-default", effort: "high" }).expect(200);
    expect(await resolveStepRouting(root, "code-feature", "plan")).toMatchObject({
      toolId: "codex", modelPoolId: "codex-default", routeReason: expect.stringContaining("app default"),
      effectiveEffort: "high"
    });
    expect(await resolveStepRouting(
      root, "code-feature", "plan", undefined, undefined, undefined, undefined, undefined,
      { effort: "low", stageEffortOverrides: { plan: "medium" } }
    )).toMatchObject({ effectiveEffort: "medium" });
    const updated = await api.patch("/api/settings").send({ defaultAgent: "claude" }).expect(200);
    expect(updated.body.aiPreferences.default.modelPoolId).toBeUndefined();
  });

  it("resolves selected workflow effort beneath task overrides", async () => {
    const api = request(createServer({ root }));
    await api.put("/api/settings/ai/workflow:code-feature:plan").send({ effort: "xhigh" }).expect(200);
    const { resolveWorkflowStepEffort } = await import("../src/core/agents/workflow-effort.ts");
    const { loadWorkflow } = await import("../src/core/workflows/index.ts");
    const workflow = await loadWorkflow(root, "code-feature");
    expect(await resolveWorkflowStepEffort(root, workflow, "plan", {})).toBe("xhigh");
    expect(await resolveWorkflowStepEffort(root, workflow, "plan", { effort: "low" })).toBe("low");
    expect(await resolveWorkflowStepEffort(root, workflow, "plan", {
      effort: "low", stageEffortOverrides: { plan: "medium" }
    })).toBe("medium");
  });
});
