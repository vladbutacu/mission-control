import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recoverWatch, runWatch, watchHistory, watchLimits } from "../src/assistant/automation-run.ts";
import type { RunStore, WatchPort } from "../src/assistant/automation-watch.ts";
import { policyDigest } from "../src/assistant/inbox-policy.ts";
import { confirmedReview } from "../src/server/routes/assistant-watch.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";

const owner = randomUUID();
const projectId = randomUUID();
const enrollment = randomUUID();
const revision = Date.parse("2026-03-22T11:00:00Z");
let root: string;
let store: RunStore;
let now: number;
const clock = () => now;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sam-watch-"));
  store = { path: join(root, "inbox.db"), key: randomBytes(32), create: true };
  now = revision + 1000;
  for (const flag of ["SIMULATION", "FEEDBACK", "ENGINEERING", "ACTIVATION"]) vi.stubEnv("HARNESS_SAM_" + flag, "1");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const target = () => ({ taskId: randomUUID(), resource: randomUUID() });

async function registration({ taskId, resource } = target()) {
  const directory = await mkdtemp(join(root, "registered-"));
  await ensureHarnessRepository(directory);
  const workflow = await loadWorkflow(directory, "code-feature");
  const workflowDigest = createHash("sha256").update(JSON.stringify(workflow)).digest("hex");
  const save = (name: string, value: unknown) =>
    writeFile(join(directory, "data/state", name + ".json"), JSON.stringify(value));
  const source = { enrollment, resource, generation: 1, projectId, taskId, expiresAt: Date.now() + 600_000 };
  const entry = {
    version: 1, id: randomUUID(), authority: randomUUID(), owner, revision: 1, confirmedAt: revision,
    confirmationId: randomUUID(), expiresAt: now + 86_400_000, project: enrollment, target: resource, projectId, taskId,
    generation: 1, workflowDigest, policyDigest, source: "engineering.review-status", trigger: "change",
    filter: "awaiting_review", action: "private.inbox", fromRevision: revision, maxActive: 1,
  };
  const update = (at: number, done: boolean) => save("tasks", [{
    id: taskId, projectId, title: "Synthetic linked task", updatedAt: new Date(at).toISOString(),
    reviewState: "none", turnCount: 1, messages: [],
    workflowRun: { workflowId: "code-feature", currentStepId: "review", completedSteps: [], stepApprovals: [] },
    ...(done && { upstream: { closedAt: new Date(at).toISOString() } }),
  }]);
  await save("sam-feedback", { sessionId: owner, receipt: null, anchor: Date.now() });
  await save("sam-engineering", source);
  await save("sam-automation-event", entry);
  await update(revision, false);
  return { port: confirmedReview(directory, owner, clock), entry, update, save };
}

const notify = (port: WatchPort, at = revision) => runWatch(store, port, { kind: "change", revision: at }, clock);
async function notices(...ports: WatchPort[]) {
  const rows = await Promise.all(ports.map(port => watchHistory(store, port, clock)));
  return rows.flatMap(row => row?.notices ?? []);
}

it("shows one notice from overlapping approved subscriptions without hiding a different review", async () => {
  const shared = target();
  const a = await registration(shared);
  const b = await registration(shared);
  const other = await registration();
  const ports = [a.port, b.port, other.port];
  await Promise.all(ports.map(port => notify(port)));
  store.create = false;
  const expected = [shared.resource, other.entry.target].sort();
  expect((await notices(...ports)).map(item => item.target).sort()).toEqual(expected);
  await b.update(revision + 100, true);
  await notify(b.port, revision + 100);
  expect(await notices(...ports)).toEqual([{ target: other.entry.target, revision }]);
  await notify(a.port);
  expect(await notices(...ports)).toEqual([{ target: other.entry.target, revision }]);
});

it("keeps live review watches independent during a delayed lookup and rejects a withdrawn registration", async () => {
  const slow = await registration();
  const ready = await registration();
  let unblock!: () => void;
  let reading!: () => void;
  const waiting = new Promise<void>(resolve => { unblock = resolve; });
  const began = new Promise<void>(resolve => { reading = resolve; });
  const stalled = { ...slow.port, observe: async (watch: Parameters<WatchPort["observe"]>[0]) => {
    const snapshot = await slow.port.observe(watch);
    reading();
    await waiting;
    return snapshot;
  } };
  const pending = notify(stalled);
  await began;
  try {
    expect(await notify(ready.port)).toBe("committed");
    expect(await notices(ready.port)).toEqual([{ target: ready.entry.target, revision }]);
    await slow.save("sam-automation-event", { ...slow.entry, confirmationId: null });
  } finally {
    unblock();
  }
  expect(await pending).toBe("skipped");
  expect(await watchHistory(store, slow.port, clock)).toBeUndefined();
  expect(await notices(ready.port)).toEqual([{ target: ready.entry.target, revision }]);
});

it("stops a cancelled collection before reading another task snapshot", async () => {
  const { port } = await registration();
  const watch = (await port.current(async entry => entry))!;
  const stop = new AbortController();
  stop.abort();
  let observation;
  try {
    observation = await port.observe(watch, stop.signal);
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AbortError") throw error;
  }
  expect(observation).toBeUndefined();
  expect(await port.observe(watch)).toEqual({ revision, waiting: true });
});

it("retains a pause across reopen and resumes only the reviewed registration once", async () => {
  const { port, save, entry } = await registration();
  const wake = { kind: "change" as const, revision, chain: [entry.id] };
  expect(await runWatch(store, port, wake, clock)).toBe("skipped");
  store.create = false;
  const paused = (await watchLimits(store, port, clock))!;
  expect(paused).toMatchObject({ pause: "cycle", attempts: 0, concurrent: 0 });
  expect(await notify(port)).toBe("skipped");
  await save("sam-automation-event", { ...entry, confirmationId: null });
  expect(await recoverWatch(store, port, paused, clock)).toBe(false);
  await save("sam-automation-event", entry);
  const approved = (await watchLimits(store, port, clock))!;
  expect(await recoverWatch(store, port, approved, clock)).toBe(true);
  expect(await recoverWatch(store, port, approved, clock)).toBe(false);
  expect(await notify(port)).toBe("committed");
  expect(await notices(port)).toEqual([{ target: entry.target, revision }]);
  expect(await watchLimits(store, port, clock))
    .toMatchObject({ pause: null, recoveries: 1, lastRecovery: "cycle", attempts: 1, concurrent: 0 });
});
