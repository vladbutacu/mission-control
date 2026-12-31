import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import * as sessions from "../src/runtime/sessions.ts";
import { readWorkflowFiles } from "../src/core/workflows/cache.ts";
import { ui } from "../src/ui/app/state.ts";
import { attentionSections } from "../src/ui/features/home/selectors.ts";
import type { HarnessTask as UiTask, AppState, WorkflowSummary } from "../src/ui/app/types.ts";
import { menuAttention } from "../src/server/menu-status.ts";
import { pollMenuAttention } from "../src/server/menu-poll.ts";
import { dashboardAccess } from "../src/server/dashboard-access.ts";
import { discoveryCachePath } from "../src/connectors/discovery-coverage.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { writeJsonFile } from "../src/core/infra/fs.ts";
import type { ConnectorConnection } from "../src/core/types.ts";

it("preserves incomplete pending status through the authenticated poll", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-poll-"));
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ status: "pending-incomplete" }), { status: 200 })
  );
  try {
    await dashboardAccess(root).initialize(3210);
    await expect(pollMenuAttention(root, 3210)).resolves.toBe("pending-incomplete");
  } finally {
    fetchMock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("distinguishes malformed service responses from a disconnected service", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-poll-invalid-"));
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{", { status: 200 }));
  try {
    await dashboardAccess(root).initialize(3210);
    await expect(pollMenuAttention(root, 3210)).resolves.toBe("stale");
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ status: ["clear"] }), { status: 200 }));
    await expect(pollMenuAttention(root, 3210)).resolves.toBe("stale");
    fetchMock.mockRejectedValue(new Error("connection refused"));
    await expect(pollMenuAttention(root, 3210)).resolves.toBe("offline");
  } finally {
    fetchMock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("retains pending assignments when another discovery cache fails and recovers", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-discovery-partial-"));
  try {
    await ensureHarnessRepository(root);
    const connection = (id: string): ConnectorConnection => ({ id, providerId: "github", authMethod: "token", status: "connected",
      connectedAt: "2026-01-01", config: { github: { owner: "org", repo: id } } });
    const good = connection("good");
    const bad = connection("bad");
    await saveConnection(root, good);
    await saveConnection(root, bad);
    const cache = (c: ConnectorConnection, inputs: unknown[]) => ({
      scope: JSON.stringify([c.id, c.identity, c.providerId, c.connectedAt, c.config.projectIds, "org", c.id, null, null, null, null, null]),
      checkedAt: new Date().toISOString(), inputs,
      coverage: { complete: true, issueLimit: false, reason: "complete", nextPage: null, continuation: null }
    });
    const goodPath = discoveryCachePath(good.id, "issues");
    const badPath = discoveryCachePath(bad.id, "issues");
    await writeJsonFile(root, goodPath, cache(good, [{ title: "Issue", upstream: {
      connectionId: good.id, provider: "github", id: "1", url: "https://github.com/org/good/issues/1"
    } }]));
    await writeJsonFile(root, badPath, cache(bad, []));
    expect(await menuAttention(root)).toBe("pending");
    await writeFile(join(root, badPath), "{");
    expect(await menuAttention(root)).toBe("pending-incomplete");
    await writeJsonFile(root, goodPath, cache(good, []));
    expect(await menuAttention(root)).toBe("stale");
    await writeJsonFile(root, badPath, cache(bad, []));
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not treat malformed discovery coverage as complete and recovers", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-discovery-"));
  try {
    await ensureHarnessRepository(root);
    const connection: ConnectorConnection = { id: "account", providerId: "github", authMethod: "token", status: "connected",
      connectedAt: "2026-01-01", config: { github: { owner: "org", repo: "repo" } } };
    await saveConnection(root, connection);
    const scope = JSON.stringify([connection.id, connection.identity, connection.providerId, connection.connectedAt,
      connection.config.projectIds, "org", "repo", null, null, null, null, null]);
    const cache = { scope, checkedAt: new Date().toISOString(), inputs: [],
      coverage: { complete: true, issueLimit: "invalid", reason: "complete", nextPage: null, continuation: null } };
    const cachePath = discoveryCachePath(connection.id, "issues");
    await writeJsonFile(root, cachePath, cache);
    expect(await menuAttention(root)).toBe("stale");
    await writeJsonFile(root, cachePath, { ...cache, coverage: { ...cache.coverage, issueLimit: false } });
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not treat a discovery cache containing an issue from another connection as clear", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-discovery-issue-"));
  try {
    await ensureHarnessRepository(root);
    const connection: ConnectorConnection = { id: "account", providerId: "github", authMethod: "token", status: "connected",
      connectedAt: "2026-01-01", config: { github: { owner: "org", repo: "repo" } } };
    await saveConnection(root, connection);
    const scope = JSON.stringify([connection.id, connection.identity, connection.providerId, connection.connectedAt,
      connection.config.projectIds, "org", "repo", null, null, null, null, null]);
    const cache = { scope, checkedAt: new Date().toISOString(), inputs: [{ title: "Issue", upstream: {
      connectionId: "other", provider: "github", id: "1", url: "https://github.com/org/repo/issues/1"
    } }], coverage: { complete: true, issueLimit: false, reason: "complete", nextPage: null, continuation: null } };
    const path = discoveryCachePath(connection.id, "issues");
    await writeJsonFile(root, path, cache);
    expect(await menuAttention(root)).toBe("stale");
    await writeJsonFile(root, path, { ...cache, inputs: [] });
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("uses live inflight tasks instead of stored runs for stalled attention", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-live-"));
  const inflight = vi.spyOn(sessions, "listInflightTaskIds").mockReturnValue(["t"]);
  try {
    await ensureHarnessRepository(root);
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([
      { id: "t", title: "Task", agent: "test", links: [], runId: "r", startedAt: "2020-01-01T00:00:00Z" }
    ]));
    await writeFile(join(root, "data/state/runs.json"), "[]");
    expect(await menuAttention(root)).toBe("pending");
    inflight.mockReturnValue([]);
    await writeFile(join(root, "data/state/runs.json"), JSON.stringify([{ id: "r", taskId: "t", status: "running" }]));
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    inflight.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps an absent job ledger absent and reports an incomplete ledger as stale", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-status-"));
  try {
    await ensureHarnessRepository(root);
    const ledger = join(root, "data/autonomy-claims");
    expect(await menuAttention(root)).toBe("clear");
    await expect(stat(ledger)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(ledger);
    expect(await menuAttention(root)).toBe("stale");
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([
      { id: "p", links: [], title: "Private", agent: "test", resolution: "completed", artifactHandoff: { status: "pending" } }
    ]));
    expect(await menuAttention(root)).toBe("pending-incomplete");
    await rm(ledger, { recursive: true });
    await writeFile(join(root, "data/state/tasks.json"), "[]");
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reports a ready forge review even when its head revision is unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-review-"));
  try {
    await ensureHarnessRepository(root);
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([{
      id: "review", title: "Review", agent: "test", links: [],
      forgeReview: { status: "ready", number: 1, checkedAt: "2026-01-01T00:00:00Z" }
    }]));
    expect(await menuAttention(root)).toBe("pending");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps settling work out of menu attention until it is ready for review", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-settling-"));
  try {
    await ensureHarnessRepository(root);
    const task = {
      id: "review", title: "Review", agent: "test", links: [], runId: "run",
      workflowRun: { workflowId: "code-feature-v3", currentStepId: "implement", stepApprovals: {} },
      activeSteeringAttempt: { phase: "settling", runId: "run", stepId: "implement" },
      forgeReview: { status: "ready", number: 1, checkedAt: "2026-01-01T00:00:00Z" }
    };
    const tasks = join(root, "data/state/tasks.json");
    await writeFile(tasks, JSON.stringify([task]));
    expect(await menuAttention(root)).toBe("clear");
    await writeFile(tasks, JSON.stringify([{ ...task, activeSteeringAttempt: undefined }]));
    expect(await menuAttention(root)).toBe("pending");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reports an incomplete settling attempt instead of treating its missing run ID as a match", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-invalid-steering-"));
  try {
    await ensureHarnessRepository(root);
    const task = {
      id: "review", title: "Review", agent: "test", links: [],
      workflowRun: { workflowId: "code-feature-v3", currentStepId: "implement", stepApprovals: {} },
      activeSteeringAttempt: { phase: "settling", stepId: "implement" },
      forgeReview: { status: "ready", number: 1, checkedAt: "2026-01-01T00:00:00Z" }
    };
    const tasks = join(root, "data/state/tasks.json");
    await writeFile(tasks, JSON.stringify([task]));
    expect(await menuAttention(root)).toBe("stale");
    await writeFile(tasks, JSON.stringify([task, { id: "blocked", title: "Blocked", agent: "test", links: [], blockedReason: "Blocked" }]));
    expect(await menuAttention(root)).toBe("pending-incomplete");
    await writeFile(tasks, JSON.stringify([{ ...task, activeSteeringAttempt: undefined }]));
    expect(await menuAttention(root)).toBe("pending");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not report clear when the required task store is corrupt or missing, and recovers", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-tasks-"));
  try {
    await ensureHarnessRepository(root);
    const tasks = join(root, "data/state/tasks.json");
    for (const invalid of ["{", "{}", "[null]"]) {
      await writeFile(tasks, invalid);
      expect(await menuAttention(root)).toBe("stale");
    }
    await rm(tasks);
    expect(await menuAttention(root)).toBe("stale");
    await writeFile(tasks, "[]");
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("marks malformed task records incomplete without hiding valid pending tasks", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-invalid-task-"));
  try {
    await ensureHarnessRepository(root);
    const tasks = join(root, "data/state/tasks.json");
    const valid = { id: "pending", title: "Task", agent: "test", links: [], blockedReason: "Blocked" };
    for (const invalid of [{ id: "bad", title: "Task", agent: "test", links: [], resolution: "invalid" }, { id: "bad" }]) {
      await writeFile(tasks, JSON.stringify([invalid]));
      expect(await menuAttention(root)).toBe("stale");
      await writeFile(tasks, JSON.stringify([invalid, valid]));
      expect(await menuAttention(root)).toBe("pending-incomplete");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps valid pending work visible when another task has malformed attention state", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-invalid-nested-"));
  try {
    await ensureHarnessRepository(root);
    const tasks = join(root, "data/state/tasks.json");
    const base = { id: "bad", title: "Task", agent: "test", links: [] };
    const pending = { ...base, id: "pending", blockedReason: "Blocked" };
    const run = { workflowId: "code-feature-v3", currentStepId: "plan", stepApprovals: {} };
    const merge = { provider: "github", url: "https://github.com/org/repo/pull/1", number: 1 };
    for (const invalid of [
      { activeSteeringAttempt: { phase: "settling", runId: "run" } },
      { activeSteeringAttempt: { phase: "invalid", runId: "run", stepId: "plan" } },
      { mergeRequest: { ...merge, state: "invalid" } },
      { mergeRequest: { ...merge, mergedAt: true } },
      { mergeRequest: { ...merge, mergedAt: "not-a-date" } },
      { mergeRequest: {} },
      { mergeRequest: "invalid" },
      { workflowRun: { ...run, stepApprovals: { plan: { stepId: "plan", status: "invalid" } } } },
      { workflowRun: { ...run, stepApprovals: { plan: null } } },
      { workflowRun: { ...run, executionPolicy: { version: "1" } } },
      { workflowRun: { ...run, planQuestion: true } },
      { workflowRun: { ...run, reviewPolicy: { reviewStepId: 1 } } },
      { reviewState: "invalid" },
      { turnCount: "1" },
      { messages: [{ author: "invalid", body: "Message" }] },
      { workflowRun: { workflowId: "code-feature-v3", currentStepId: "plan", stepApprovals: null } },
      { workflowRun: { workflowId: "code-feature-v3", currentStepId: "plan", stepApprovals: {}, completedSteps: "plan" } },
      { messages: "invalid" },
      { blockedReason: 42 },
      { startedAt: "not-a-date" },
      { forgeReview: { status: ["ready"] } },
      { forgeReview: { status: "invalid" } },
      { artifactHandoff: { status: ["pending"] } },
      { artifactHandoff: { status: "invalid" } },
      { upstream: { closedAt: true } },
      { upstream: { closedAt: "not-a-date" } },
      { workflowRun: { workflowId: "code-feature-v3", currentStepId: "plan", stepApprovals: {}, planDecision: { status: ["pending"] } } },
      { workflowRun: { workflowId: "code-feature-v3", currentStepId: "plan", stepApprovals: {}, planDecision: { status: "invalid" } } }
    ]) {
      await writeFile(tasks, JSON.stringify([{ ...base, ...invalid }]));
      expect(await menuAttention(root), JSON.stringify(invalid)).toBe("stale");
      await writeFile(tasks, JSON.stringify([{ ...base, ...invalid }, pending]));
      expect(await menuAttention(root), JSON.stringify(invalid)).toBe("pending-incomplete");
    }
    await writeFile(tasks, JSON.stringify([{ ...base, mergeRequest: { ...merge, state: "open" } }]));
    expect(await menuAttention(root)).toBe("pending");
    await writeFile(tasks, JSON.stringify([{ ...base, resolution: "completed", mergeRequest: { ...merge, state: "merged", mergedAt: "2026-01-01T00:00:00Z" } }]));
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reports corrupt project registry coverage and recovers without hiding known pending work", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-projects-"));
  try {
    await ensureHarnessRepository(root);
    const projects = join(root, "data/state/projects.json");
    expect(await menuAttention(root)).toBe("clear");
    for (const invalid of ["{", "{}", "[null]", '[{"id":"p"}]']) {
      await writeFile(projects, invalid);
      expect(await menuAttention(root)).toBe("stale");
    }
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([
      { id: "p", links: [], title: "Private", agent: "test", resolution: "completed", artifactHandoff: { status: "pending" } }
    ]));
    expect(await menuAttention(root)).toBe("pending-incomplete");
    await writeFile(projects, "[]");
    await writeFile(join(root, "data/state/tasks.json"), "[]");
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reports invalid connector state and source decisions as incomplete and recovers", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-connectors-"));
  try {
    await ensureHarnessRepository(root);
    const connectors = join(root, "data/state/connectors.json");
    for (const invalid of ["{", "{}", '{"connections":[null]}', '{"connections":[],"sourceDecisions":{"deferred":[]}}']) {
      await writeFile(connectors, invalid);
      expect(await menuAttention(root)).toBe("stale");
    }
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([
      { id: "p", links: [], title: "Private", agent: "test", resolution: "completed", artifactHandoff: { status: "pending" } }
    ]));
    expect(await menuAttention(root)).toBe("pending-incomplete");
    await writeFile(connectors, '{"connections":[]}');
    await writeFile(join(root, "data/state/tasks.json"), "[]");
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reports incomplete settings coverage while retaining known pending work and recovers", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-settings-"));
  try {
    await ensureHarnessRepository(root);
    const settings = join(root, "data/state/settings.json");
    const original = await readFile(settings, "utf8");
    for (const invalid of ["{", "[]", '{"activityThresholds":[]}', '{"activityThresholds":{"staleMs":"invalid"}}']) {
      await writeFile(settings, invalid);
      expect(await menuAttention(root)).toBe("stale");
    }
    await rm(settings);
    expect(await menuAttention(root)).toBe("stale");
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([
      { id: "p", links: [], title: "Private", agent: "test", resolution: "completed", artifactHandoff: { status: "pending" } }
    ]));
    expect(await menuAttention(root)).toBe("pending-incomplete");
    await writeFile(settings, original);
    await writeFile(join(root, "data/state/tasks.json"), "[]");
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps provider and workflow read failures from appearing clear", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-coverage-"));
  try {
    await ensureHarnessRepository(root);
    const conditions = join(root, "data/state/provider-conditions.json");
    for (const invalid of ["{", "{}", '{"version":1,"episodes":[null]}']) {
      await writeFile(conditions, invalid);
      expect(await menuAttention(root)).toBe("stale");
    }
    await rm(conditions);
    expect(await menuAttention(root)).toBe("clear");
    const workflow = join(root, "workflows/code-feature-v3.yml");
    const original = await readFile(workflow, "utf8");
    await writeFile(workflow, "invalid: [");
    expect(await menuAttention(root)).toBe("stale");
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([
      { id: "p", links: [], title: "Private", agent: "test", resolution: "completed", artifactHandoff: { status: "pending" } }
    ]));
    expect(await menuAttention(root)).toBe("pending-incomplete");
    await writeFile(workflow, original);
    await writeFile(join(root, "data/state/tasks.json"), "[]");
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retains blocked and resumable tasks when workflow loading fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-workflow-failure-"));
  try {
    await ensureHarnessRepository(root);
    await writeFile(join(root, "workflows/code-feature-v3.yml"), "invalid: [");
    const tasks = join(root, "data/state/tasks.json");
    for (const state of [{ blockedReason: "Blocked" }, { pausedAt: "2026-01-01" }, { interruptedAt: "2026-01-01" }]) {
      await writeFile(tasks, JSON.stringify([{ id: "t", title: "Task", agent: "test", links: [], ...state }]));
      expect(await menuAttention(root)).toBe("pending-incomplete");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not depend on persisted run buckets for live activity", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-runs-"));
  try {
    await ensureHarnessRepository(root);
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([
      { id: "t", title: "Task", agent: "test", links: [], runId: "r", startedAt: new Date().toISOString() }
    ]));
    const runs = join(root, "data/state/runs.json");
    for (const invalid of ["{", "{}", "[null]"]) {
      await writeFile(runs, invalid);
      expect(await menuAttention(root)).toBe("clear");
    }
    await writeFile(runs, JSON.stringify([{ id: "r", taskId: "t", status: "running" }]));
    expect(await menuAttention(root)).toBe("clear");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


it("reports a pending plan approval for an inflight task", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-plan-"));
  const inflight = vi.spyOn(sessions, "listInflightTaskIds").mockReturnValue(["plan"]);
  try {
    await ensureHarnessRepository(root);
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([{
      id: "plan", title: "Plan", agent: "test", links: [], startedAt: new Date().toISOString(),
      workflowRun: { workflowId: "code-feature-v3", currentStepId: "plan", stepApprovals: {},
        planDecision: { status: "pending", version: 1, createdAt: "2026-01-01T00:00:00Z" } }
    }]));
    expect(await menuAttention(root)).toBe("pending");
  } finally {
    inflight.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});


it("matches dashboard reply attention for investigation and conversation steps", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-menu-reply-parity-"));
  const previous = ui.data;
  try {
    await ensureHarnessRepository(root);
    const workflow = (await readWorkflowFiles(root)).get("bugfix")!;
    const task = {
      id: "investigation", title: "Investigation", agent: "test", links: [],
      messages: [{ author: "agent", body: "Investigation response" }],
      workflowRun: { workflowId: "bugfix", currentStepId: "investigate", completedSteps: [], stepApprovals: {} }
    };
    ui.data = { workflows: [workflow as unknown as WorkflowSummary], inflightTaskIds: [] } as unknown as AppState;
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([task]));
    expect(attentionSections([task as unknown as UiTask])).toEqual([]);
    expect(await menuAttention(root)).toBe("clear");
    const conversation = (await readWorkflowFiles(root)).get("data-analysis")!;
    const reply = { ...task, workflowRun: { ...task.workflowRun, workflowId: conversation.id, currentStepId: conversation.initial } };
    ui.data = { workflows: [conversation as unknown as WorkflowSummary], inflightTaskIds: [] } as unknown as AppState;
    await writeFile(join(root, "data/state/tasks.json"), JSON.stringify([reply]));
    expect(attentionSections([reply as unknown as UiTask]).map(section => section.id)).toEqual(["awaiting"]);
    expect(await menuAttention(root)).toBe("pending");
  } finally {
    ui.data = previous;
    await rm(root, { recursive: true, force: true });
  }
});
