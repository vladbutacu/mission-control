import { approveTaskRequest } from "./helpers/approve-task-request.ts";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask } from "../src/core/tasks/tasks.ts";
import { listOperationalHistory, queueOperationalTaskEvent, flushOperationalTaskEvents, recordOperationalEvent } from "../src/core/tasks/history.ts";
import { getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { reconcileInterruptedTasks } from "../src/core/bootstrap/reconciliation.ts";
import { flushReviewTaskTransitions } from "../src/core/tasks/review-inbox.ts";
import { listConnections, saveConnection } from "../src/connectors/store.ts";
import { createServer } from "../src/server/app.ts";
import request from "supertest";

describe("operational history", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mc-history-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("records a workflow approval in the task timeline through the normal API", async () => {
    const task = await createTask(root, {
      title: "Approve the operational plan",
      description: "A task with an operator review gate.",
      source: "manual",
      workflowId: "bugfix"
    });
    const app = createServer({ root, packageRoot: process.cwd(), testMode: true });

    await approveTaskRequest(app, root, task.id);

    const response = await request(app).get(`/api/tasks/${task.id}/history`).expect(200);
    expect(response.body.entries).toEqual([
      expect.objectContaining({
        actor: "operator",
        action: "step_approved",
        outcome: "success",
        taskId: task.id,
        taskTitle: task.title
      })
    ]);
  });

  it("records versioned plan feedback without storing the feedback text", async () => {
    const task = await createTask(root, {
      title: "Request plan edits", description: "Review a plan before implementation.", source: "manual", workflowId: "bugfix"
    });
    await updateTask(root, task.id, (current) => {
      const run = current.workflowRun!;
      const policy = run.reviewPolicy!;
      return {
        ...current,
        workflowRun: {
          ...run,
          currentStepId: policy.gateStepId,
          completedSteps: [...run.completedSteps, policy.planningStepId],
          planArtifacts: [{
            version: 1, content: "Keep the API stable.", runId: "run-plan-review", stepId: policy.planningStepId,
            createdAt: "2026-12-01T10:00:00.000Z", references: []
          }],
          planDecision: {
            version: 1, policyRevision: policy.revision, reason: policy.reason, openDecision: policy.openDecision,
            status: "pending", createdAt: "2026-12-01T10:00:00.000Z"
          }
        }
      };
    });
    const app = createServer({ root, packageRoot: process.cwd(), testMode: true });

    await request(app).post(`/api/tasks/${task.id}/request-plan-changes`).send({
      version: 1, feedback: "private plan feedback"
    }).expect(200);

    const events = (await request(app).get(`/api/tasks/${task.id}/history`).expect(200)).body.entries;
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "plan_changes_requested", actor: "operator", outcome: "success" })
    ]));
    expect(JSON.stringify(events)).not.toContain("private plan feedback");
  });

  it("records a queued retry through the normal API", async () => {
    const task = await createTask(root, {
      title: "Retry an attempt", description: "Retry this task safely.", source: "manual", workflowId: "bugfix"
    });
    await updateTask(root, task.id, (current) => {
      const { reviewPolicy: _policy, ...workflowRun } = current.workflowRun!;
      return { ...current, workflowRun };
    });
    const app = createServer({ root, packageRoot: process.cwd(), testMode: true });

    const requeue = () => request(app).post(`/api/tasks/${task.id}/requeue`).expect(200);
    await requeue();
    await requeue();

    const firstAttempt = (await request(app).get(`/api/tasks/${task.id}/history`).expect(200)).body.entries;
    expect(firstAttempt).toEqual([expect.objectContaining({ action: "task_requeued", actor: "operator", outcome: "success" })]);

    await updateTask(root, task.id, (current) => ({
      ...current,
      runId: "run-between-requeues",
      startedAt: "2026-12-01T10:00:00.000Z"
    }));
    await requeue();

    const attempts = (await request(app).get(`/api/tasks/${task.id}/history`).expect(200)).body.entries;
    expect(attempts).toHaveLength(2);
    expect(new Set(attempts.map((entry: { id: string }) => entry.id)).size).toBe(2);
  });

  it("records steering once by command identity without storing its text", async () => {
    const task = await createTask(root, {
      title: "Steer a running attempt", description: "Use a live task.", source: "manual", workflowId: "bugfix"
    });
    const runId = "run-steering-history";
    const commandId = "123e4567-e89b-42d3-a456-426614174000";
    await updateTask(root, task.id, (current) => ({
      ...current,
      runId,
      activeSteeringAttempt: { runId, stepId: current.workflowRun!.currentStepId, phase: "open", followups: 0 }
    }));
    const app = createServer({ root, packageRoot: process.cwd(), testMode: true });

    const submit = () => request(app).post(`/api/tasks/${task.id}/messages`).send({
      body: "private correction text", targetRunId: runId, commandId
    }).expect(201);
    await submit();
    await submit();

    const events = (await request(app).get(`/api/tasks/${task.id}/history`).expect(200)).body.entries;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "steering_submitted", actor: "operator", outcome: "queued", runId });
    expect(JSON.stringify(events)).not.toContain("private correction text");
  });

  it("records connector configuration without storing connector payloads", async () => {
    const connection = await saveConnection(root, {
      id: "history-connector", providerId: "github", status: "connected", authMethod: "token",
      accountLabel: "Example", connectedAt: "2026-12-01T10:00:00.000Z", config: {}
    });
    const app = createServer({ root, packageRoot: process.cwd(), testMode: true });

    await request(app).patch(`/api/connectors/${connection.id}`).send({ apiKey: "must-not-log" }).expect(200);

    const events = (await request(app).get("/api/history").expect(200)).body.entries;
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "connector_configured", targetId: connection.id, actor: "operator" })
    ]));
    expect(JSON.stringify(events)).not.toContain("must-not-log");
  });

  it("replays a connector event only when its persisted connection state matches", async () => {
    const connection = {
      id: "crash-connector", providerId: "github", status: "connected", authMethod: "token",
      accountLabel: "Example", connectedAt: "2026-12-01T10:00:00.000Z", config: {}
    };
    const connections = [connection];
    await writeFile(path.join(root, "data", "state", "connectors.json"), `${JSON.stringify({ connections }, null, 2)}\n`);
    const expectedConnectionsHash = createHash("sha256").update(JSON.stringify(connections)).digest("hex");
    await writeFile(path.join(root, "data", "state", "connector-history-outbox.json"), `${JSON.stringify({
      version: 1,
      events: [{
        expectedConnectionsHash,
        event: {
          id: "connector:crash-connector:connected", eventTime: connection.connectedAt, actor: "operator",
          action: "connector_connected", outcome: "success", summary: "Updated a provider connection.",
          targetId: connection.id, targetTitle: connection.providerId
        }
      }]
    }, null, 2)}\n`);

    await listConnections(root);
    await listConnections(root);

    expect((await listOperationalHistory(root)).entries)
      .toEqual([expect.objectContaining({ id: "connector:crash-connector:connected", action: "connector_connected" })]);
    expect(JSON.parse(await readFile(path.join(root, "data", "state", "connector-history-outbox.json"), "utf8")).events)
      .toHaveLength(0);
  });

  it("records interrupted task recovery with the system actor", async () => {
    const task = await createTask(root, {
      title: "Recover a crashed task", description: "Was running when the process stopped.", source: "manual"
    });
    const run = await createRun(root, {
      taskId: task.id, taskTitle: task.title, agent: task.agent, status: "running",
      startedAt: "2026-12-01T10:00:00.000Z", artifacts: []
    });
    await updateTask(root, task.id, (current) => ({ ...current, runId: run.id }));

    await reconcileInterruptedTasks(root);

    expect((await listOperationalHistory(root, { taskId: task.id })).entries)
      .toEqual([expect.objectContaining({ action: "task_recovered", actor: "system", outcome: "interrupted", runId: run.id })]);
  });

  it("recovers an event after the task commit and drops an event before it", async () => {
    const task = await createTask(root, {
      title: "Recover event persistence", description: "Exercise the task outbox.", source: "manual"
    });
    const old = await getTask(root, task.id);
    const next = { ...old!, pausedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" };
    const event = {
      id: "task-outbox:pause", eventTime: next.updatedAt, actor: "operator", action: "task_paused", outcome: "success",
      summary: "Paused the task.", taskId: task.id, taskTitle: task.title
    };

    await queueOperationalTaskEvent(root, next, event);
    await flushOperationalTaskEvents(root, [old!]);
    expect((await listOperationalHistory(root, { taskId: task.id })).entries).toHaveLength(0);

    await queueOperationalTaskEvent(root, next, event);
    await writeFile(path.join(root, "data", "state", "tasks.json"), `${JSON.stringify([next], null, 2)}\n`);
    await flushOperationalTaskEvents(root, [next]);
    await flushOperationalTaskEvents(root, [next]);
    expect((await listOperationalHistory(root, { taskId: task.id })).entries)
      .toEqual([expect.objectContaining({ id: event.id, action: "task_paused" })]);
    expect(JSON.parse(await readFile(path.join(root, "data", "state", "operational-history-outbox.json"), "utf8")).events)
      .toHaveLength(0);
  });

  it("paginates equal-time entries in stable newest-first order", async () => {
    for (const id of ["equal:a", "equal:b", "equal:c"]) {
      await recordOperationalEvent(root, {
        id, eventTime: "2026-12-01T10:00:00.000Z", actor: "unknown", action: "test", outcome: "success",
        summary: "Historical context remains readable.", taskId: "removed-task", taskTitle: "Removed task"
      });
    }

    const first = await listOperationalHistory(root, { pageSize: 2, taskId: "removed-task" });
    const second = await listOperationalHistory(root, {
      pageSize: 2, taskId: "removed-task", ...(first.nextCursor ? { cursor: first.nextCursor } : {})
    });

    expect(first.entries.map(({ id }) => id)).toEqual(["equal:c", "equal:b"]);
    expect(first.entries[0]).toMatchObject({ taskTitle: "Removed task", actor: "unknown" });
    expect(second.entries.map(({ id }) => id)).toEqual(["equal:a"]);
    expect(second.nextCursor).toBeNull();
  });

  const makeEvents = (ids: string[]) => ids.map((id) => ({
    id, eventTime: "2026-12-01T10:00:00.000Z", actor: "system", action: "test", outcome: "success", summary: `Event ${id}.`
  }));
  const caseEvents = makeEvents(["a", "B", "b", "A"]);

  async function walk(pageSize = 1): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listOperationalHistory(root, { pageSize, ...(cursor ? { cursor } : {}) });
      seen.push(...page.entries.map(({ id }) => id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return seen;
  }

  it("returns every equal-time event once when ids differ only in case", async () => {
    await writeFile(path.join(root, "data", "state", "history-events.json"), `${JSON.stringify({ version: 1, events: caseEvents })}\n`);
    expect(await walk()).toEqual(["b", "a", "B", "A"]);
  });

  it.each([1, 2, 3])("walks ids with _ and non-ASCII characters once each at page size %i", async (pageSize) => {
    const ids = ["a", "B", "b", "A", "a_b", "aB", "é", "z"];
    await writeFile(path.join(root, "data", "state", "history-events.json"), `${JSON.stringify({ version: 1, events: makeEvents(ids) })}\n`);
    expect(await walk(pageSize)).toEqual([...ids].sort().reverse());
  });

  it("rebuilds an index stored in the old locale order", async () => {
    await writeFile(path.join(root, "data", "state", "history-events.json"), `${JSON.stringify({ version: 1, events: caseEvents })}\n`);
    await listOperationalHistory(root);
    const indexPath = path.join(root, "data", "state", "history-index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8")) as { version: number; segments: Array<{ file: string }> };
    const old = ["B", "b", "A", "a"].map((id) => caseEvents.find((event) => event.id === id));
    await writeFile(path.join(root, index.segments[0]!.file), JSON.stringify({ version: 1, events: old }));
    await writeFile(indexPath, JSON.stringify({ ...index, version: 1 }));

    expect(await walk()).toEqual(["b", "a", "B", "A"]);
  });

  it("searches history with combined filters and keeps cursor pages stable during insertion", async () => {
    const app = createServer({ root, packageRoot: process.cwd(), testMode: true });
    const events = [
      { id: "search:a", eventTime: "2026-12-01T10:00:00.000Z", actor: "operator", action: "plan_approved", outcome: "success", summary: "Approved the deployment plan.", taskId: "task-1", taskTitle: "Deploy service", projectId: "project-a" },
      { id: "search:b", eventTime: "2026-12-01T10:00:00.000Z", actor: "operator", action: "plan_approved", outcome: "success", summary: "Approved the deployment checklist.", taskId: "task-1", taskTitle: "Deploy service", projectId: "project-a" },
      { id: "search:c", eventTime: "2026-12-01T10:00:00.000Z", actor: "system", action: "task_recovered", outcome: "success", summary: "Recovered the deployment.", taskId: "task-1", taskTitle: "Deploy service", projectId: "project-a" },
      { id: "search:d", eventTime: "2026-12-01T10:00:00.000Z", actor: "operator", action: "plan_approved", outcome: "success", summary: "Approved an unrelated plan.", taskId: "task-2", taskTitle: "Other task", projectId: "project-b" }
    ];
    for (const event of events) await recordOperationalEvent(root, event);

    const first = await request(app).get("/api/history").query({
      q: "deployment plan", projectId: "project-a", taskId: "task-1", actor: "operator", action: "plan_approved",
      from: "2026-12-01T09:00:00.000Z", to: "2026-12-01T11:00:00.000Z", pageSize: 1
    }).expect(200);
    expect(first.body.entries.map((entry: { id: string }) => entry.id)).toEqual(["search:b"]);
    expect(typeof first.body.nextCursor).toBe("string");

    await recordOperationalEvent(root, {
      id: "search:late", eventTime: "2026-12-01T10:00:00.000Z", actor: "operator", action: "plan_approved", outcome: "success",
      summary: "Approved the deployment plan.", taskId: "task-1", taskTitle: "Deploy service", projectId: "project-a"
    });
    const second = await request(app).get("/api/history").query({
      q: "deployment plan", projectId: "project-a", taskId: "task-1", actor: "operator", action: "plan_approved",
      from: "2026-12-01T09:00:00.000Z", to: "2026-12-01T11:00:00.000Z", pageSize: 1, cursor: first.body.nextCursor
    }).expect(200);
    expect(second.body.entries.map((entry: { id: string }) => entry.id)).toEqual(["search:a"]);
    expect(second.body.entries.some((entry: { id: string }) => entry.id === "search:late")).toBe(false);

    const noMatches = await request(app).get("/api/history").query({ q: "missing phrase", projectId: "project-a" }).expect(200);
    expect(noMatches.body.entries).toEqual([]);
    expect(noMatches.body.nextCursor).toBeNull();
  });

  it("rebuilds the ordered page index after an interrupted write without parsing all events on warm pages", async () => {
    const events = Array.from({ length: 600 }, (_, index) => ({
      id: `bulk:${String(index).padStart(4, "0")}`, eventTime: "2026-12-01T10:00:00.000Z", actor: "system",
      action: "bulk_event", outcome: "success", summary: `Archived decision ${index}.`, taskId: "bulk-task", taskTitle: "Bulk task"
    }));
    const eventsPath = path.join(root, "data", "state", "history-events.json");
    await writeFile(eventsPath, `${JSON.stringify({ version: 1, events })}\n`);

    const first = await listOperationalHistory(root, { pageSize: 3 });
    expect(first.entries.map(({ id }) => id)).toEqual(["bulk:0599", "bulk:0598", "bulk:0597"]);
    const index = JSON.parse(await readFile(path.join(root, "data", "state", "history-index.json"), "utf8")) as { segments: Array<{ count: number; file: string }> };
    expect(index.segments.map(({ count }) => count)).toEqual([256, 256, 88]);

    await rm(path.join(root, "data", "state", index.segments[0]!.file), { force: true });
    expect((await listOperationalHistory(root, { pageSize: 1 })).entries.map(({ id }) => id)).toEqual(["bulk:0599"]);

    const interrupted = {
      id: "bulk:interrupted", eventTime: "2026-12-01T10:00:00.000Z", actor: "operator", action: "bulk_event",
      outcome: "success", summary: "Recovery marker survived an interrupted index write.", taskId: "bulk-task", taskTitle: "Bulk task"
    };
    await writeFile(eventsPath, `${JSON.stringify({ version: 1, events: [...events, interrupted] })}\n`);
    const recovered = await listOperationalHistory(root, { q: "recovery marker", pageSize: 2 });
    expect(recovered.entries.map(({ id }) => id)).toEqual(["bulk:interrupted"]);

    await recordOperationalEvent(root, {
      id: "bulk:old-a", eventTime: "2020-01-01T00:00:00.000Z", actor: "operator", action: "bulk_event", outcome: "success",
      summary: "Out of order marker A.", taskId: "bulk-task", taskTitle: "Bulk task"
    });
    await recordOperationalEvent(root, {
      id: "bulk:old-z", eventTime: "2020-01-01T00:00:00.000Z", actor: "operator", action: "bulk_event", outcome: "success",
      summary: "Out of order marker Z.", taskId: "bulk-task", taskTitle: "Bulk task"
    });
    const allIds: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await listOperationalHistory(root, { pageSize: 100, ...(cursor ? { cursor } : {}) });
      allIds.push(...page.entries.map(({ id }) => id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(allIds.slice(-2)).toEqual(["bulk:old-z", "bulk:old-a"]);
  });

  it("indexes events written by review inbox recovery", async () => {
    const requestIdentity = {
      id: "task-1:plan:2", taskId: "task-1", kind: "plan", eventTime: "2026-12-01T10:00:00.000Z",
      actor: "operator", taskTitle: "Review a plan", summary: "Plan v2 needs review"
    };
    await writeFile(path.join(root, "data", "state", "history-events-outbox.json"), `${JSON.stringify({
      version: 1, transitions: [{ previous: [requestIdentity], next: [], changedAt: "2026-12-01T10:01:00.000Z" }]
    })}\n`);

    await flushReviewTaskTransitions(root, []);

    expect((await listOperationalHistory(root, { taskId: "task-1" })).entries).toEqual([
      expect.objectContaining({ id: requestIdentity.id, action: "review_requested", outcome: "resolved" })
    ]);
  });

  it("continues a no-match search after a bounded segment scan", async () => {
    const events = Array.from({ length: 4608 }, (_, index) => ({
      id: `segment:${String(index).padStart(4, "0")}`, eventTime: "2026-12-01T10:00:00.000Z", actor: "operator",
      action: "task_updated", outcome: "success", summary: index === 0 ? "Rare deep-search marker." : `Stored record ${index}.`,
      taskId: "segment-task", taskTitle: "Segmented history"
    }));
    await writeFile(path.join(root, "data", "state", "history-events.json"), `${JSON.stringify({ version: 1, events })}\n`);

    const first = await listOperationalHistory(root, { q: "rare deep-search marker", pageSize: 10 });
    expect(first.entries).toEqual([]);
    expect(first.nextCursor).not.toBeNull();
    const second = await listOperationalHistory(root, { q: "rare deep-search marker", pageSize: 10, cursor: first.nextCursor! });
    expect(second.entries.map(({ id }) => id)).toEqual(["segment:0000"]);
    expect(second.nextCursor).toBeNull();
  });
});
