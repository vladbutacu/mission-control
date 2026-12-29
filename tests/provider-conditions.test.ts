import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";
import { readJsonFile, writeJsonFile } from "../src/core/infra/fs.ts";
import {
  listProviderConditions,
  markProviderConditionsRead,
  observeProviderCondition,
  reconcileTaskConditions,
  resolveProviderCondition,
  unavailableToolsForRouting
} from "../src/core/agents/provider-conditions.ts";

describe("provider condition episodes", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-provider-conditions-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => rm(root, { recursive: true, force: true }));

  const observation = (evidenceAt: string) => ({
    scope: { kind: "pool" as const, toolId: "claude" as const, modelPoolId: "claude-opus" as const },
    reason: "credits-exhausted" as const,
    evidenceAt,
    severity: "critical" as const,
    summary: "Claude ran out of credits for this model.",
    affectedStages: ["plan"],
    suggestedAction: { kind: "refresh-usage" as const, label: "Refresh usage" },
    resetAt: "2026-12-02T20:00:00.000Z"
  });

  it("merges concurrent observations, retains read state, resolves and opens a new episode on recurrence", async () => {
    await Promise.all([
      observeProviderCondition(root, observation("2026-12-02T19:00:00.000Z")),
      observeProviderCondition(root, observation("2026-12-02T19:00:01.000Z"))
    ]);
    const first = await listProviderConditions(root);
    expect(first).toMatchObject({ totalCount: 1, unreadCount: 1 });
    expect(first.entries[0]).toMatchObject({
      reason: "credits-exhausted",
      scope: { kind: "pool", toolId: "claude", modelPoolId: "claude-opus" },
      evidenceAt: "2026-12-02T19:00:01.000Z",
      state: "open"
    });

    await markProviderConditionsRead(root, [first.entries[0]!.id]);
    expect(await listProviderConditions(root)).toMatchObject({ unreadCount: 0, entries: [{ read: true }] });

    await resolveProviderCondition(root, observation("2026-12-02T19:30:00.000Z").scope, "credits-exhausted", "2026-12-02T19:30:00.000Z");
    await observeProviderCondition(root, observation("2026-12-02T20:01:00.000Z"));
    const afterRestart = await listProviderConditions(root);
    expect(afterRestart).toMatchObject({ totalCount: 2, unreadCount: 1 });
    expect(afterRestart.entries[0]!.id).not.toBe(first.entries[0]!.id);
    expect(afterRestart.entries[0]).toMatchObject({ state: "open", read: false });
    expect(afterRestart.entries[1]).toMatchObject({ state: "resolved", read: true });
  });

  it("keeps tool-scoped conditions addressable without task identity", async () => {
    await observeProviderCondition(root, {
      scope: { kind: "tool", toolId: "claude" },
      reason: "authentication-failed",
      evidenceAt: "2026-12-02T19:00:00.000Z",
      severity: "warning",
      summary: "Claude authentication failed.",
      affectedStages: [],
      suggestedAction: { kind: "open-settings", label: "Open agent settings" }
    });
    expect(await listProviderConditions(root)).toMatchObject({
      totalCount: 1,
      entries: [{ scope: { kind: "tool", toolId: "claude" }, state: "open" }]
    });
  });

  it("retires warnings for tasks already deleted before startup without touching other warnings", async () => {
    const time = "2026-12-02T19:00:00.000Z";
    await observeProviderCondition(root, observation(time));
    for (const taskId of ["active", "deleted"]) {
      await observeProviderCondition(root, {
        ...observation(taskId === "deleted" ? "2099-01-01T00:00:00.000Z" : time),
        scope: { kind: "stage", toolId: "claude", taskId, stageId: "implement" },
        reason: "stage-blocked"
      });
    }
    await writeJsonFile(root, "data/state/tasks.json", [{ id: "active" }]);
    await reconcileTaskConditions(root);
    const { entries } = await listProviderConditions(root);
    expect(entries).toHaveLength(3);
    expect(entries.filter(entry => entry.state === "resolved").map(entry => entry.scope.taskId)).toEqual(["deleted"]);
  });

  it("keeps critical failures visible even when dismissed from an old tab", async () => {
    const app = request(createServer({ root, testMode: true }));
    const current = await observeProviderCondition(root, observation("2026-12-02T19:00:00.000Z"));
    await app.post("/api/provider-conditions/dismiss").send({ id: current.id, lastSeenAt: current.lastSeenAt }).expect(409);
    expect((await listProviderConditions(root, { queue: true })).entries[0]?.id).toBe(current.id);
  });

  it("resurfaces legacy dismissed critical and stage-blocking episodes", async () => {
    const critical = await observeProviderCondition(root, observation("2026-12-02T19:00:00.000Z"));
    const stage = await observeProviderCondition(root, {
      ...observation("2026-12-02T19:00:01.000Z"),
      scope: { kind: "stage", toolId: "claude", taskId: "task", stageId: "plan" },
      reason: "stage-blocked", severity: "warning"
    });
    const file = "data/state/provider-conditions.json";
    const store = await readJsonFile<{ episodes: Array<{ dismissed?: boolean }> }>(root, file, { episodes: [] });
    store.episodes.forEach(entry => { entry.dismissed = true; });
    await writeJsonFile(root, file, store);
    expect((await listProviderConditions(root, { queue: true })).entries.map(e => e.id).sort()).toEqual([critical.id, stage.id].sort());
    const app = request(createServer({ root, testMode: true }));
    await app.post("/api/provider-conditions/dismiss").send({ id: stage.id, lastSeenAt: stage.lastSeenAt }).expect(409);
  });

  it("dismisses only the displayed warning, preserves routing and shows a later recurrence", async () => {
    const app = request(createServer({ root, testMode: true }));
    const warning = {
      ...observation("2026-12-02T19:00:00.000Z"),
      scope: { kind: "tool", toolId: "claude" },
      reason: "authentication-failed",
      severity: "warning",
      summary: "Claude needs sign-in."
    } as const;
    const first = await observeProviderCondition(root, warning);
    const current = await observeProviderCondition(root, { ...warning, evidenceAt: "2026-12-02T19:05:00.000Z" });
    const dismiss = (lastSeenAt: string) => app.post("/api/provider-conditions/dismiss").send({ id: first.id, lastSeenAt });
    await dismiss(first.lastSeenAt).expect(409);
    expect((await listProviderConditions(root)).entries[0]?.dismissed).toBeFalsy();
    await dismiss(current.lastSeenAt).expect(200, { dismissed: true });
    expect(await listProviderConditions(root)).toMatchObject({
      unreadCount: 0, entries: [{ id: first.id, state: "open", read: false, dismissed: true }]
    });
    expect(await unavailableToolsForRouting(root)).toContain("claude");
    const restore = (lastSeenAt: string) => app.post("/api/provider-conditions/restore").send({ id: first.id, lastSeenAt });
    await restore(first.lastSeenAt).expect(409);
    await restore(current.lastSeenAt).expect(200, { dismissed: false });
    expect((await listProviderConditions(root, { queue: true })).entries[0]?.id).toBe(first.id);
    await dismiss(current.lastSeenAt).expect(200);
    await resolveProviderCondition(root, warning.scope, warning.reason, "2026-12-02T19:10:00.000Z");
    await observeProviderCondition(root, { ...warning, evidenceAt: "2026-12-02T19:15:00.000Z" });
    const next = await listProviderConditions(root);
    expect(next.unreadCount).toBe(1);
    expect(next.entries[0]!.id).not.toBe(first.id);
    expect(next.entries[0]!.dismissed).toBeFalsy();
  });

  it("pages active warnings before old history can crowd them out of Home", async () => {
    const active = await observeProviderCondition(root, observation("2026-12-01T19:00:00.000Z"));
    const newer = await observeProviderCondition(root, {
      ...observation("2026-12-02T19:00:00.000Z"),
      scope: { kind: "tool", toolId: "opencode" },
      reason: "missing-executable"
    });
    await resolveProviderCondition(root, newer.scope, newer.reason, "2026-12-02T19:05:00.000Z");
    const response = await request(createServer({ root, testMode: true })).get("/api/provider-conditions?queue=1&pageSize=1").expect(200);
    expect(response.body).toMatchObject({ entries: [{ id: active.id }], totalCount: 1, nextCursor: null });
  });

  it("excludes only tools with an open authentication failure from routing", async () => {
    await observeProviderCondition(root, {
      scope: { kind: "tool", toolId: "claude" },
      reason: "authentication-failed",
      evidenceAt: "2026-12-02T19:00:00.000Z",
      severity: "warning",
      summary: "Claude authentication failed.",
      affectedStages: [],
      suggestedAction: { kind: "open-settings", label: "Open agent settings" }
    });
    await observeProviderCondition(root, {
      scope: { kind: "tool", toolId: "codex" },
      reason: "usage-unknown",
      evidenceAt: "2026-12-02T19:01:00.000Z",
      severity: "info",
      summary: "Codex usage unknown.",
      affectedStages: [],
      suggestedAction: { kind: "open-settings", label: "Open agent settings" }
    });

    expect(await unavailableToolsForRouting(root)).toEqual(new Set(["claude"]));
    await resolveProviderCondition(root, { kind: "tool", toolId: "claude" }, "authentication-failed", "2026-12-02T19:02:00.000Z");
    expect(await unavailableToolsForRouting(root)).toEqual(new Set());
  });

  it("redacts provider tokens and bounds condition summaries", async () => {
    await observeProviderCondition(root, {
      scope: { kind: "tool", toolId: "claude" },
      reason: "authentication-failed",
      evidenceAt: "2026-12-02T19:00:00.000Z",
      severity: "warning",
      summary: `Invalid token sk-12345678901234567890 ${"detail ".repeat(100)}`,
      affectedStages: [],
      suggestedAction: { kind: "open-settings", label: "Open agent settings" }
    });
    const summary = (await listProviderConditions(root)).entries[0]!.summary;
    expect(summary).not.toContain("sk-12345678901234567890");
    expect(summary.length).toBeLessThanOrEqual(500);
  });

  it("reuses review inbox read state without deleting other event ids", async () => {
    await observeProviderCondition(root, {
      scope: { kind: "tool", toolId: "claude" },
      reason: "authentication-failed",
      evidenceAt: "2026-12-02T19:00:00.000Z",
      severity: "warning",
      summary: "Claude authentication failed.",
      affectedStages: [],
      suggestedAction: { kind: "open-settings", label: "Open agent settings" }
    });
    await writeJsonFile(root, "data/state/history-reads.json", {
      version: 1,
      readAtByEventId: { "task-1:plan:1": "2026-12-02T19:00:00.000Z" }
    });
    const episode = (await listProviderConditions(root)).entries[0]!;
    await markProviderConditionsRead(root, [episode.id]);
    expect(await readJsonFile(root, "data/state/history-reads.json", { version: 1, readAtByEventId: {} })).toMatchObject({
      readAtByEventId: { "task-1:plan:1": expect.any(String), [episode.id]: expect.any(String) }
    });
  });

  it("ignores stale recovery and observations and does not reopen a newer resolved episode", async () => {
    const scope = observation("2026-12-02T19:00:00.000Z").scope;
    await observeProviderCondition(root, observation("2026-12-02T19:10:00.000Z"));
    expect(await resolveProviderCondition(root, scope, "credits-exhausted", "2026-12-02T19:05:00.000Z")).toBe(false);
    expect(await listProviderConditions(root)).toMatchObject({ totalCount: 1, entries: [{ state: "open" }] });

    expect(await resolveProviderCondition(root, scope, "credits-exhausted", "2026-12-02T19:15:00.000Z")).toBe(true);
    await observeProviderCondition(root, observation("2026-12-02T19:12:00.000Z"));
    expect(await listProviderConditions(root)).toMatchObject({ totalCount: 1, entries: [{ state: "resolved" }] });
  });

  it("returns an empty page when a missing cursor has no older result", async () => {
    await observeProviderCondition(root, observation("2026-12-02T19:00:00.000Z"));
    const cursor = Buffer.from(JSON.stringify({ lastSeenAt: "2026-12-01T00:00:00.000Z", id: "deleted" }), "utf8").toString("base64url");
    expect(await listProviderConditions(root, { cursor })).toMatchObject({ entries: [], nextCursor: null, totalCount: 1 });
  });

  it("exposes tool-only conditions through the read API", async () => {
    await observeProviderCondition(root, {
      scope: { kind: "tool", toolId: "claude" },
      reason: "authentication-failed",
      evidenceAt: "2026-12-02T19:00:00.000Z",
      severity: "warning",
      summary: "Claude authentication failed.",
      affectedStages: [],
      suggestedAction: { kind: "open-settings", label: "Open agent settings" }
    });
    const app = createServer({ root, testMode: true });
    const response = await request(app).get("/api/provider-conditions").expect(200);
    expect(response.body.entries[0]).toMatchObject({ scope: { kind: "tool", toolId: "claude" }, state: "open", read: false });
    await request(app).post("/api/provider-conditions/read").send({ episodeIds: [response.body.entries[0].id] }).expect(200, { marked: 1 });
    expect((await request(app).get("/api/provider-conditions").expect(200)).body.unreadCount).toBe(0);
  });

  it("resolves tool warnings on deliberate disablement without changing pool settings", async () => {
    const app = createServer({ root, testMode: true });
    const config = await request(app).get("/api/agent-config").expect(200);
    const claudePool = config.body.config.pools.find((pool: { toolId: string }) => pool.toolId === "claude");
    await observeProviderCondition(root, {
      scope: { kind: "tool", toolId: "claude" },
      reason: "authentication-failed",
      evidenceAt: "2026-12-02T19:00:00.000Z",
      severity: "warning",
      summary: "Claude authentication failed.",
      affectedStages: [],
      suggestedAction: { kind: "open-settings", label: "Open agent settings" }
    });

    await request(app).post("/api/agent-config/tools/claude/enabled").send({ enabled: false }).expect(200);
    const disabled = await request(app).get("/api/agent-config").expect(200);
    expect(disabled.body.config.tools.find((tool: { id: string }) => tool.id === "claude").enabled).toBe(false);
    expect(disabled.body.config.pools.find((pool: { id: string }) => pool.id === claudePool.id).enabled).toBe(claudePool.enabled);
    expect(await listProviderConditions(root)).toMatchObject({ entries: [{ state: "resolved" }] });
  });
});
