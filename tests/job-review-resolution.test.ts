import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { withJobClaims } from "../src/autonomy/claim-store.ts";
import { acquireClaim, enqueueClaim, markDispatched, settleClaim } from "../src/core/storage/claims.ts";
import { jobClaimKey } from "../src/autonomy/job-identity.ts";
import { listJobReviews } from "../src/autonomy/runtime.ts";

it("binds competing resolutions to the inspected review and records only one outcome", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-resolution-"));
  try {
    await ensureHarnessRepository(root);
    await withJobClaims(root, async tx => {
      const key = jobClaimKey("clickup-ticket-sync", "due:2026-01-01T00:00:00Z");
      await enqueueClaim(tx, key, 100);
      const lease = (await acquireClaim(tx, key, 100, 100))!;
      await markDispatched(tx, lease, 101);
      await settleClaim(tx, lease, 102, "uncertain");
    });
    const { inspectJobResolution, resolveJobReview } = await import("../src/autonomy/job-review-resolution.ts");
    const id = (await listJobReviews(root))[0]!.id;
    const inspection = await inspectJobResolution(root, id);
    expect(inspection.status).toBe("pending");
    if (inspection.status !== "pending" || !inspection.token) throw Error("Missing inspection");
    expect(await resolveJobReview(root, id, "operator", "0".repeat(64), "retry", "no_effect")).toBe(false);
    expect(await resolveJobReview(root, id, "viewer", inspection.token, "retry", "no_effect")).toBe(false);
    expect(await resolveJobReview(root, id, "operator", inspection.token, "retry", "partial")).toBe(false);
    const results = await Promise.all([
      resolveJobReview(root, id, "operator", inspection.token, "committed", "completed"),
      resolveJobReview(root, id, "operator", inspection.token, "retry", "no_effect")
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await listJobReviews(root)).toHaveLength(0);
    expect((await inspectJobResolution(root, id)).status).toBe("resolved");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("replays the recorded decision after a crash between comment and claim writes", async () => {
  const { createTask, updateTask } = await import("../src/core/tasks/tasks.ts");
  const { runClickUpTicketSync } = await import("../src/autonomy/handlers/clickup-ticket-sync.ts");
  const { writeJsonFile } = await import("../src/core/infra/fs.ts");
  const { reconcileComment, pendingClickUpComment } = await import("../src/connectors/providers/clickup-sync-state.ts");
  const { inspectJobResolution, resolveJobReview } = await import("../src/autonomy/job-review-resolution.ts");
  const { vi } = await import("vitest");
  const comments = await import("../src/connectors/providers/clickup-sync-state.ts");
  const root = await mkdtemp(join(tmpdir(), "review-replay-"));
  try {
    await ensureHarnessRepository(root);
    let attempt = "";
    await withJobClaims(root, async tx => {
      const key = jobClaimKey("clickup-ticket-sync", "manual:replay");
      await enqueueClaim(tx, key, 100);
      const lease = (await acquireClaim(tx, key, 100, 100))!;
      await markDispatched(tx, lease, 101);
      await settleClaim(tx, lease, 102, "uncertain");
      attempt = JSON.stringify([key.lineage, key.occurrence, lease.generation]);
    });
    await writeJsonFile(root, join(root, "data/state/connectors.json"), { connections: [{
      id: "account", providerId: "clickup", status: "connected", authMethod: "token",
      accountLabel: "Workspace", connectedAt: "2026-01-01T00:00:00Z", config: { clickup: { subscribedListIds: ["l1"] } }
    }] });
    const task = await createTask(root, { source: "clickup", title: "Work", description: "Test", links: [],
      upstream: { provider: "clickup", connectionId: "account", id: "abc", url: "https://app.clickup.com/t/abc" } });
    await updateTask(root, task.id, current => ({ ...current, startedAt: "2026-01-01T00:00:00Z" }));
    await writeJsonFile(root, join(root, "data/state/clickup-sync.json"), {
      version: 2, partitions: [{ connectionId: "account", state: {
        listCursors: {}, tasks: { abc: { clickUpTaskId: "abc", harnessTaskId: task.id, listId: "l1" } },
        pendingComment: { attempt, clickUpTaskId: "abc", harnessTaskId: task.id, kind: "pickup" }
      } }]
    });
    const id = (await listJobReviews(root))[0]!.id;
    const first = await inspectJobResolution(root, id);
    if (first.status !== "pending" || !first.token) throw Error("Missing token");
    const spy = vi.spyOn(comments, "reconcileComment").mockImplementationOnce(async (...args) => {
      await reconcileComment(...args);
      throw Error("Simulated crash after durable comment update");
    });
    await expect(resolveJobReview(root, id, "operator", first.token, "committed", "completed")).rejects.toThrow("Simulated crash");
    spy.mockRestore();
    expect(await pendingClickUpComment(root)).toBeUndefined();
    const restarted = await inspectJobResolution(root, id);
    expect(restarted).toMatchObject({ status: "pending", token: first.token, recoveryDecision: "committed" });
    expect(await resolveJobReview(root, id, "operator", first.token, "retry", "no_effect")).toBe(false);
    expect(await resolveJobReview(root, id, "operator", first.token, "committed", "completed")).toBe(true);
    expect(await resolveJobReview(root, id, "operator", first.token, "committed", "completed")).toBe(false);
    expect(await listJobReviews(root)).toHaveLength(0);
    const posts: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") posts.push(url);
      if (url.includes("/list/l1/task")) return Response.json({ tasks: [{ id: "abc", name: "Work" }] });
      if (url.includes("/comment")) return Response.json({ comments: [] });
      return Response.json({});
    };
    const sync = await runClickUpTicketSync(root, { token: "fixture", fetchImpl });
    expect(sync.summary).toContain("lists 1");
    expect(posts).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("retains the chosen outcome after the scheduler acquires the same occurrence", async () => {
  const { inspectJobResolution, resolveJobReview } = await import("../src/autonomy/job-review-resolution.ts");
  const root = await mkdtemp(join(tmpdir(), "review-generation-"));
  try {
    await ensureHarnessRepository(root);
    const key = jobClaimKey("clickup-ticket-sync", "due:2026-01-01T00:00:00Z");
    await withJobClaims(root, async tx => {
      await enqueueClaim(tx, key, 100);
      const lease = (await acquireClaim(tx, key, 100, 100))!;
      await markDispatched(tx, lease, 101);
      await settleClaim(tx, lease, 102, "uncertain");
    });
    const id = (await listJobReviews(root))[0]!.id;
    const review = await inspectJobResolution(root, id);
    if (review.status !== "pending" || !review.token) throw Error("Missing token");
    expect(await resolveJobReview(root, id, "operator", review.token, "retry", "no_effect")).toBe(true);
    await withJobClaims(root, async tx => { expect(await acquireClaim(tx, key, Date.now(), 100)).toBeDefined(); });
    expect(await inspectJobResolution(root, id)).toMatchObject({ status: "resolved", decision: "retry", token: review.token });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("rejects a changed comment identity at the JSON write", async () => {
  const { reconcileComment, pendingClickUpComment } = await import("../src/connectors/providers/clickup-sync-state.ts");
  const { writeJsonFile } = await import("../src/core/infra/fs.ts");
  const root = await mkdtemp(join(tmpdir(), "review-comment-"));
  try {
    await ensureHarnessRepository(root);
    const file = join(root, "data/state/clickup-sync.json");
    const state = {
      listCursors: {}, tasks: { b: { clickUpTaskId: "b", harnessTaskId: "t", listId: "l" } },
      pendingComment: { attempt: "attempt", clickUpTaskId: "a", harnessTaskId: "t", kind: "pickup" }
    };
    await writeJsonFile(root, file, state);
    const expected = await pendingClickUpComment(root);
    state.pendingComment.clickUpTaskId = "b";
    await writeJsonFile(root, file, state);
    await expect(reconcileComment(root, "attempt", "committed", { expected })).rejects.toThrow("changed");
    expect(await pendingClickUpComment(root)).toMatchObject({ clickUpTaskId: "b" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("serializes two dashboard decisions racing the CLI", async () => {
  const { inspectJobResolution, resolveJobReview } = await import("../src/autonomy/job-review-resolution.ts");
  const { runJobsCommand } = await import("../src/server/jobs-cli.ts");
  const root = await mkdtemp(join(tmpdir(), "review-cli-race-"));
  try {
    await ensureHarnessRepository(root);
    await withJobClaims(root, async tx => {
      const key = jobClaimKey("clickup-ticket-sync", "manual:race");
      await enqueueClaim(tx, key, 100);
      const lease = (await acquireClaim(tx, key, 100, 100))!;
      await markDispatched(tx, lease, 101);
      await settleClaim(tx, lease, 102, "uncertain");
    });
    const id = (await listJobReviews(root))[0]!.id;
    const review = await inspectJobResolution(root, id);
    if (review.status !== "pending" || !review.token) throw Error("Missing token");
    const token = review.token;
    const results = await Promise.allSettled([
      resolveJobReview(root, id, "operator", token, "committed", "completed"),
      resolveJobReview(root, id, "operator", token, "retry", "no_effect"),
      runJobsCommand(["reconcile", "clickup-ticket-sync", "committed", token], root)
    ]);
    const wins = results.filter(result => result.status === "fulfilled" && result.value !== false);
    expect(wins).toHaveLength(1);
    expect(await inspectJobResolution(root, id)).toMatchObject({ status: "resolved", token });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("rejects a vanished pending comment without a durable reconciliation receipt", async () => {
  const { writeJsonFile } = await import("../src/core/infra/fs.ts");
  const { inspectJobResolution, resolveJobReview } = await import("../src/autonomy/job-review-resolution.ts");
  const { vi } = await import("vitest");
  const comments = await import("../src/connectors/providers/clickup-sync-state.ts");
  const root = await mkdtemp(join(tmpdir(), "review-missing-comment-"));
  try {
    await ensureHarnessRepository(root);
    let attempt = "";
    await withJobClaims(root, async tx => {
      const key = jobClaimKey("clickup-ticket-sync", "manual:missing");
      await enqueueClaim(tx, key, 100);
      const lease = (await acquireClaim(tx, key, 100, 100))!;
      await markDispatched(tx, lease, 101);
      await settleClaim(tx, lease, 102, "uncertain");
      attempt = JSON.stringify([key.lineage, key.occurrence, lease.generation]);
    });
    await writeJsonFile(root, join(root, "data/state/connectors.json"), { connections: [{
      id: "account", providerId: "clickup", status: "connected", authMethod: "token",
      accountLabel: "Workspace", connectedAt: "2026-01-01T00:00:00Z", config: {}
    }] });
    const file = join(root, "data/state/clickup-sync.json");
    await writeJsonFile(root, file, {
      version: 2, partitions: [{ connectionId: "account", state: {
        listCursors: {}, tasks: { abc: { clickUpTaskId: "abc", harnessTaskId: "t1", listId: "l1" } },
        pendingComment: { attempt, clickUpTaskId: "abc", harnessTaskId: "t1", kind: "pickup" }
      } }]
    });
    const id = (await listJobReviews(root))[0]!.id;
    const review = await inspectJobResolution(root, id);
    if (review.status !== "pending" || !review.token) throw Error("Missing token");
    const spy = vi.spyOn(comments, "reconcileComment").mockRejectedValueOnce(Error("crash before write"));
    await expect(resolveJobReview(root, id, "operator", review.token, "committed", "completed")).rejects.toThrow("crash");
    spy.mockRestore();
    await writeJsonFile(root, file, { version: 2, partitions: [{ connectionId: "account", state: {
      listCursors: {}, tasks: { abc: { clickUpTaskId: "abc", harnessTaskId: "t1", listId: "l1" } }
    } }] });
    expect(await resolveJobReview(root, id, "operator", review.token, "committed", "completed")).toBe(false);
    expect(await listJobReviews(root)).toHaveLength(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("refuses CLI inspection of a changed comment after an interrupted decision", async () => {
  const { writeJsonFile } = await import("../src/core/infra/fs.ts");
  const { inspectJobResolution, resolveJobReview } = await import("../src/autonomy/job-review-resolution.ts");
  const { runJobsCommand } = await import("../src/server/jobs-cli.ts");
  const { vi } = await import("vitest");
  const comments = await import("../src/connectors/providers/clickup-sync-state.ts");
  const root = await mkdtemp(join(tmpdir(), "review-changed-comment-"));
  try {
    await ensureHarnessRepository(root);
    let attempt = "";
    await withJobClaims(root, async tx => {
      const key = jobClaimKey("clickup-ticket-sync", "manual:changed");
      await enqueueClaim(tx, key, 100);
      const lease = (await acquireClaim(tx, key, 100, 100))!;
      await markDispatched(tx, lease, 101);
      await settleClaim(tx, lease, 102, "uncertain");
      attempt = JSON.stringify([key.lineage, key.occurrence, lease.generation]);
    });
    const file = join(root, "data/state/clickup-sync.json");
    await writeJsonFile(root, join(root, "data/state/connectors.json"), { connections: [{
      id: "account", providerId: "clickup", status: "connected", authMethod: "token",
      accountLabel: "Workspace", connectedAt: "2026-01-01T00:00:00Z", config: {}
    }] });
    const state = { listCursors: {}, tasks: {}, pendingComment: {
      attempt, clickUpTaskId: "a", harnessTaskId: "t", kind: "pickup"
    } };
    const sync = { version: 2, partitions: [{ connectionId: "account", state }] };
    await writeJsonFile(root, file, sync);
    const id = (await listJobReviews(root))[0]!.id;
    const review = await inspectJobResolution(root, id);
    if (review.status !== "pending" || !review.token) throw Error("Missing token");
    const spy = vi.spyOn(comments, "reconcileComment").mockRejectedValueOnce(Error("crash"));
    await expect(resolveJobReview(root, id, "operator", review.token, "committed", "completed")).rejects.toThrow("crash");
    spy.mockRestore();
    state.pendingComment.clickUpTaskId = "b";
    await writeJsonFile(root, file, sync);
    await expect(runJobsCommand(["inspect", "clickup-ticket-sync"], root)).rejects.toThrow();
    expect(await inspectJobResolution(root, id)).toEqual({ status: "unavailable" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("serializes concurrent dashboard HTTP decisions and rejects an untrusted origin", async () => {
  const { default: request } = await import("supertest");
  const { createServer } = await import("../src/server/app.ts");
  const { inspectJobResolution } = await import("../src/autonomy/job-review-resolution.ts");
  const root = await mkdtemp(join(tmpdir(), "review-http-race-"));
  try {
    await ensureHarnessRepository(root);
    await withJobClaims(root, async tx => {
      const key = jobClaimKey("clickup-ticket-sync", "manual:http-race");
      await enqueueClaim(tx, key, 100);
      const lease = (await acquireClaim(tx, key, 100, 100))!;
      await markDispatched(tx, lease, 101);
      await settleClaim(tx, lease, 102, "uncertain");
    });
    const id = (await listJobReviews(root))[0]!.id;
    const review = await inspectJobResolution(root, id);
    if (review.status !== "pending" || !review.token) throw Error("Missing token");
    const app = createServer({ root, testMode: true });
    const endpoint = `/api/autonomy/reviews/${id}/resolve`;
    const post = (decision: string, evidence: string) => request(app).post(endpoint)
      .set("Host", "localhost").set("Origin", "http://localhost")
      .send({ token: review.token, decision, evidence });
    await request(app).post(endpoint).set("Host", "localhost").set("Origin", "http://other.example")
      .send({ token: review.token, decision: "retry", evidence: "no_effect" }).expect(403);
    const results = await Promise.all([post("committed", "completed"), post("retry", "no_effect")]);
    expect(results.filter(result => result.status === 200)).toHaveLength(1);
    expect(results.filter(result => result.status === 409)).toHaveLength(1);
    expect(await listJobReviews(root)).toHaveLength(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
