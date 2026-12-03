import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { defaultJobTier, effectiveAiPreference, jobTier } from "../src/core/agents/config/preferences.ts";
import { loadAgentConfig } from "../src/core/agents/config/store.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { loadHarnessSettings } from "../src/core/settings.ts";
import { createServer } from "../src/server/app.ts";
import { stubEnabledAgentToolsAsInstalled } from "./helpers/installed-agent-tools.ts";

describe("agent tiers: Main agent and Light jobs", () => {
  let root: string;
  beforeEach(async () => {
    stubEnabledAgentToolsAsInstalled();
    root = await mkdtemp(path.join(tmpdir(), "harness-agents-tiers-"));
    await ensureHarnessRepository(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function resolve(operation: string, launch?: Parameters<typeof effectiveAiPreference>[3]) {
    return effectiveAiPreference(await loadHarnessSettings(root), await loadAgentConfig(root), operation, launch);
  }

  it("gives each job the tier from the table", () => {
    for (const job of ["intake", "quickstarts", "merge-request", "autonomy:p1:doc-gardening", "autonomy:doc-gardening"]) {
      expect(defaultJobTier(job), job).toBe("light");
    }
    for (const job of ["quality-gate", "terminal", "autonomy:p1:turn-evolution-review", "autonomy:project-self-improvement",
      "autonomy:p1:project-operational-triage"]) {
      expect(defaultJobTier(job), job).toBe("main");
    }
  });

  it("resolves exactly as before when no light entry is saved", async () => {
    const api = request(createServer({ root }));
    await api.patch("/api/settings").send({ defaultAgent: "claude" }).expect(200);
    await api.put("/api/settings/ai/default").send({ modelPoolId: "claude-default", effort: "high" }).expect(200);
    await api.put("/api/settings/ai/merge-request").send({ effort: "low" }).expect(200);
    expect(await resolve("intake")).toEqual({ toolId: "claude", modelPoolId: "claude-default", effort: "high" });
    expect(await resolve("quality-gate")).toEqual({ toolId: "claude", modelPoolId: "claude-default", effort: "high" });
    expect(await resolve("merge-request")).toEqual({ toolId: "claude", modelPoolId: "claude-default", effort: "low" });
  });

  it("applies the light entry to light jobs only, below the job's own setting and above Main", async () => {
    const api = request(createServer({ root }));
    await api.patch("/api/settings").send({ defaultAgent: "claude" }).expect(200);
    await api.put("/api/settings/ai/default").send({ effort: "high" }).expect(200);
    await api.put("/api/settings/ai/light").send({ toolId: "codex", modelPoolId: "codex-default", effort: "low" }).expect(200);
    expect(await resolve("intake")).toEqual({ toolId: "codex", modelPoolId: "codex-default", effort: "low" });
    expect(await resolve("quality-gate")).toMatchObject({ toolId: "claude", effort: "high" });
    // The job's own tool wins; the light model belongs to another tool, so it does not apply.
    await api.put("/api/settings/ai/quickstarts").send({ toolId: "claude" }).expect(200);
    expect(await resolve("quickstarts")).toEqual({ toolId: "claude", effort: "low" });
    // A launch pick beats everything.
    expect(await resolve("intake", { effort: "medium" })).toMatchObject({ effort: "medium" });
  });

  it("lets a light entry without a tool follow the Main agent's tool", async () => {
    const api = request(createServer({ root }));
    await api.patch("/api/settings").send({ defaultAgent: "codex" }).expect(200);
    await api.put("/api/settings/ai/light").send({ effort: "low" }).expect(200);
    expect(await resolve("intake")).toMatchObject({ toolId: "codex", effort: "low" });
    expect((await resolve("quality-gate")).effort).toBeUndefined();
  });

  it("moves a job to the other tier, and removes the entry when the move equals the default", async () => {
    const api = request(createServer({ root }));
    await api.patch("/api/settings").send({ defaultAgent: "codex" }).expect(200);
    await api.put("/api/settings/ai/light").send({ effort: "low" }).expect(200);
    await api.put("/api/settings/ai-tier/intake").send({ tier: "main" }).expect(200);
    expect(jobTier(await loadHarnessSettings(root), "intake")).toBe("main");
    expect((await resolve("intake")).effort).toBeUndefined();
    const back = await api.put("/api/settings/ai-tier/intake").send({ tier: "light" }).expect(200);
    expect(back.body.aiJobTiers).toBeUndefined();
    await api.put("/api/settings/ai-tier/quality-gate").send({ tier: "light" }).expect(200);
    expect(await resolve("quality-gate")).toMatchObject({ effort: "low" });
    // The settings PATCH cannot rewrite tiers.
    await api.patch("/api/settings").send({ aiJobTiers: {} }).expect(200);
    expect(jobTier(await loadHarnessSettings(root), "quality-gate")).toBe("light");
  });

  it("validates the light entry and the tier", async () => {
    const api = request(createServer({ root }));
    await api.put("/api/settings/ai/light").send({ toolId: "claude", modelPoolId: "codex-default" }).expect(400);
    await api.put("/api/settings/ai/light").send({ toolId: "unknown" }).expect(400);
    await api.put("/api/settings/ai/light").send({ toolId: "grok", effort: "high" }).expect(400);
    await api.put("/api/settings/ai/light").send({ effort: "fast" }).expect(400);
    await api.put("/api/settings/ai-tier/intake").send({ tier: "heavy" }).expect(400);
    await api.put("/api/settings/ai-tier/nothing").send({ tier: "main" }).expect(400);
    await api.put("/api/settings/ai/light").send({ toolId: "codex", effort: "low" }).expect(200);
    const cleared = await api.put("/api/settings/ai/light").send({}).expect(200);
    expect(cleared.body.aiPreferences?.light).toBeUndefined();
  });

  it("drops a light model that belonged to the old Main agent, and keeps one with its own tool", async () => {
    const api = request(createServer({ root }));
    await api.patch("/api/settings").send({ defaultAgent: "codex" }).expect(200);
    await api.put("/api/settings/ai/light").send({ modelPoolId: "codex-default", effort: "low" }).expect(200);
    const moved = await api.patch("/api/settings").send({ defaultAgent: "claude" }).expect(200);
    expect(moved.body.aiPreferences.light).toEqual({ effort: "low" });
    await api.put("/api/settings/ai/light").send({ toolId: "codex", modelPoolId: "codex-default" }).expect(200);
    const kept = await api.patch("/api/settings").send({ defaultAgent: "codex" }).expect(200);
    expect(kept.body.aiPreferences.light).toMatchObject({ toolId: "codex", modelPoolId: "codex-default" });
  });

  it("treats a light tool, model or effort as a pin that routing may not replace", async () => {
    const { resolveOperationLaunch } = await import("../src/core/agents/config/operation-launch.ts");
    const api = request(createServer({ root }));
    await api.patch("/api/settings").send({ defaultAgent: "codex" }).expect(200);
    await api.put("/api/settings/ai/light").send({ toolId: "claude", modelPoolId: "claude-default" }).expect(200);
    const light = await resolveOperationLaunch(root, "intake", { autoFallback: true });
    expect(light.tool.id).toBe("claude");
    expect(light.pool.id).toBe("claude-default");
    // The same call for a Main agent job follows the Main agent.
    expect((await resolveOperationLaunch(root, "quality-gate", { autoFallback: true })).tool.id).toBe("codex");
  });

  it("saves a job's own setting and its tier in one write, or neither", async () => {
    const api = request(createServer({ root }));
    await api.patch("/api/settings").send({ defaultAgent: "codex" }).expect(200);
    const saved = await api.put("/api/settings/ai-tier/quality-gate").send({ tier: "light", preference: { effort: "low" } }).expect(200);
    expect(saved.body.aiJobTiers).toEqual({ "quality-gate": "light" });
    expect(saved.body.aiPreferences["quality-gate"]).toEqual({ effort: "low" });
    // A bad preference rejects the whole request: the tier stays where it was.
    await api.put("/api/settings/ai-tier/quality-gate").send({ tier: "main", preference: { toolId: "unknown" } }).expect(400);
    expect(jobTier(await loadHarnessSettings(root), "quality-gate")).toBe("light");
    // Removing an exception clears both in one call.
    const removed = await api.put("/api/settings/ai-tier/quality-gate").send({ tier: "main", preference: {} }).expect(200);
    expect(removed.body.aiJobTiers).toBeUndefined();
    expect(removed.body.aiPreferences["quality-gate"]).toBeUndefined();
  });
});
