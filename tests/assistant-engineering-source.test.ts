import { loadWorkflow } from "../src/core/workflows/index.ts";
import { advanceWorkflowStep, createWorkflowRun } from "../src/core/workflows/run.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { withFileLock } from "../src/core/infra/fs.ts";
import { engineeringSource } from "../src/assistant/engineering-source.ts";

let root: string;
const grant = {
  enrollment: randomUUID(), resource: randomUUID(), generation: 1,
  projectId: "private-project", taskId: "private-task", expiresAt: Date.now() + 600_000,
};
const request = {
  enrollment: grant.enrollment, resource: grant.resource, generation: 1, limit: 1, deadlineMs: 5000,
};
const task = {
  id: grant.taskId, projectId: grant.projectId, updatedAt: "2026-12-15T10:00:00.000Z",
  messages: [{ author: "agent", body: "private message" }],
  workflowRun: { workflowId: "code-feature", currentStepId: "plan", completedSteps: [], stepApprovals: {} },
};
const signal = new AbortController().signal;
const file = "data/state/tasks.json";
const store = (...tasks: object[]) => writeFile(join(root, file), JSON.stringify(tasks));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "engineering-source-"));
  await ensureHarnessRepository(root);
  await store(task);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("limits the injected source to one registered read and denies caller-supplied authority", async () => {
  const source = engineeringSource(root, () => grant);
  expect(Object.keys(source).sort()).toEqual(["manifest", "read"]);
  expect(source.manifest).toEqual({ id: "engineering", version: 1, kinds: ["engineering-status"],
    mode: "snapshot", capabilities: ["read"] });
  for (const patch of [{ limit: 2 }, { deadlineMs: 0 }, { deadlineMs: Infinity }, { page: "next" },
    { operation: "run" }, { projectId: grant.projectId }, { url: "http://localhost" }, { generation: 0 }]) {
    expect(await source.read({ ...request, ...patch }, signal)).toEqual({ state: "blocked", reason: "invalid" });
  }
  for (const patch of [{ generation: 2 }, { resource: randomUUID() }, { enrollment: randomUUID() }]) {
    expect(await source.read({ ...request, ...patch }, signal)).toEqual({ state: "blocked", reason: "denied" });
  }
});

it("derives operator attention from the workflow and binds stable checkpoints to this generation", async () => {
  const source = engineeringSource(root, () => grant);
  const first = await source.read(request, signal);
  if (first.state !== "complete") throw Error("missing snapshot");
  expect(first.items[0]?.payload).toMatchObject({ status: "in_progress", reason: "awaiting_operator" });
  expect(JSON.stringify(first)).not.toContain("private");
  const resume = { ...request, checkpoint: first.checkpoint };
  expect(await source.read(resume, signal)).toMatchObject({ state: "complete", checkpoint: first.checkpoint });
  const next = engineeringSource(root, () => ({ ...grant, generation: 2 }));
  expect(await next.read({ ...resume, generation: 2 }, signal)).toEqual({ state: "blocked", reason: "reset" });
  await store({ ...task, messages: [] });
  expect(await source.read(resume, signal)).toEqual({ state: "blocked", reason: "reset" });
  await store({ ...task, messages: [], updatedAt: "2026-12-15T10:01:00.000Z" });
  const advanced = await source.read(resume, signal);
  expect(advanced).toMatchObject({ state: "complete", items: [{ payload: { reason: "none" } }] });
  expect(await source.read(resume, signal)).toEqual({ state: "blocked", reason: "reset" });
  await store(task);
  if (advanced.state !== "complete") throw Error("missing updated snapshot");
  const restarted = engineeringSource(root, () => grant);
  expect(await restarted.read({ ...request, checkpoint: advanced.checkpoint }, signal))
    .toEqual({ state: "blocked", reason: "reset" });
});

it("checks cancellation, expiry and revocation before exposing any snapshot", async () => {
  const expired = engineeringSource(root, () => ({ ...grant, expiresAt: Date.now() - 1 }));
  expect(await expired.read(request, signal)).toEqual({ state: "blocked", reason: "denied" });
  let active: typeof grant | null = grant;
  const source = engineeringSource(root, () => active);
  const controller = new AbortController();
  const cancelled = source.read(request, controller.signal);
  controller.abort();
  expect(await cancelled).toEqual({ state: "blocked", reason: "retry" });
  const pending = source.read(request, signal);
  active = null;
  expect(await pending).toEqual({ state: "blocked", reason: "denied" });
  active = grant;
  await withFileLock(root, file, async () => {
    expect(await source.read({ ...request, deadlineMs: 5 }, signal)).toEqual({ state: "blocked", reason: "retry" });
  });
});

it("fails closed on ambiguous identity, bad workflow references and unregistered status values", async () => {
  const source = engineeringSource(root, () => grant);
  await store(task, task);
  expect(await source.read(request, signal)).toEqual({ state: "blocked", reason: "invalid" });
  for (const patch of [{ updatedAt: "yesterday" }, { statusOverride: { value: "private" } },
    { workflowRun: { ...task.workflowRun, workflowId: "../private" } },
    { workflowRun: { ...task.workflowRun, currentStepId: "handoff", activeStepIds: [], completedSteps: "handoff" } },
    { workflowRun: { ...task.workflowRun, currentStepId: "constructor" } }]) {
    await store({ ...task, ...patch });
    expect(await source.read(request, signal)).toEqual({ state: "blocked", reason: "invalid" });
  }
  expect(await readFile(join(root, file), "utf8")).toContain("constructor");
});

it("never retargets a previously issued reader when a host reuses its aliases", async () => {
  let active = grant;
  const source = engineeringSource(root, () => active);
  expect(await source.read(request, signal)).toMatchObject({ state: "complete" });
  active = { ...grant, taskId: "different-task", projectId: "different-project" };
  await store({ ...task, id: active.taskId, projectId: active.projectId, updatedAt: "2026-12-16T10:00:00.000Z" });
  expect(await source.read(request, signal)).toEqual({ state: "blocked", reason: "denied" });
});

it("discards a read revoked during lock release without advancing the checkpoint", async () => {
  let active: typeof grant | null = grant;
  let checks = 0;
  const source = engineeringSource(root, () => {
    if (++checks === 3) queueMicrotask(() => { active = null; });
    return active;
  });
  expect(await source.read(request, signal)).toEqual({ state: "blocked", reason: "denied" });
  active = grant;
  await store({ ...task, updatedAt: "2026-12-15T09:00:00.000Z" });
  expect(await source.read(request, signal)).toMatchObject({ state: "complete" });
});

it("contains host lookup errors at registration and before reading", async () => {
  let available = true;
  const lookup = () => {
    if (!available) throw Error("private diagnostic");
    return grant;
  };
  const source = engineeringSource(root, lookup);
  available = false;
  expect(await source.read(request, signal)).toEqual({ state: "blocked", reason: "denied" });
  expect(await engineeringSource(root, lookup).read(request, signal)).toEqual({ state: "blocked", reason: "denied" });
});

it("distinguishes a pending merge from a closed parallel workflow at the terminal step", async () => {
  const workflow = await loadWorkflow(root, "code-feature");
  const { run, done } = advanceWorkflowStep(workflow, {
    ...createWorkflowRun(workflow), currentStepId: "handoff", activeStepIds: ["handoff"],
  });
  expect(done).toBe(true);
  expect(run.activeStepIds).toEqual([]);
  const source = engineeringSource(root, () => grant);
  await store({ ...task, workflowRun: run, mergeRequest: { id: "private" } });
  expect(await source.read(request, signal)).toMatchObject({
    state: "complete", items: [{ change: "upsert", payload: { status: "in_review" } }],
  });
  await store({ ...task, workflowRun: run, updatedAt: "2026-12-15T11:00:00.000Z" });
  expect(await source.read(request, signal)).toMatchObject({
    state: "complete", items: [{ change: "remove", payload: { status: "done", reason: "closed" } }],
  });
});

it("retains the revision floor on renewal and never changes the bound identity", async () => {
  let active = { ...grant };
  const source = engineeringSource(root, () => active);
  const first = await source.read(request, signal);
  expect(first.state).toBe("complete");
  active.expiresAt += 600_000;
  expect(await source.read(request, signal)).toMatchObject({ state: "complete" });
  await store({ ...task, updatedAt: "2026-12-15T09:59:00.000Z" });
  active.expiresAt += 600_000;
  expect(await source.read(request, signal)).toEqual({ state: "blocked", reason: "reset" });
  for (const patch of [{ projectId: "another" }, { taskId: "another" }, { generation: 2 }, { expiresAt: 1 }]) {
    active = { ...grant, ...patch };
    expect(await source.read({ ...request, generation: active.generation }, signal)).toEqual({ state: "blocked", reason: "denied" });
  }
});
