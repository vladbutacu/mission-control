import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { writeJsonFile } from "../src/core/infra/fs.ts";
import { automationReply } from "../src/assistant/automation.ts";
import { appendRecord, confirmedEntry, offer, records } from "../src/assistant/automation-grant.ts";
import { confirmedReview } from "../src/server/routes/assistant-watch.ts";
import { applyChange, inspectLifecycle, prepareChange } from "../src/assistant/automation-lifecycle.ts";
import { runWatch, watchLimits } from "../src/assistant/automation-run.ts";
import type { RuleChange } from "../src/shared/assistant-lifecycle.ts";

const start = Date.parse("2035-01-08T06:00:00Z");
const owner = randomUUID();
const source = { enrollment: randomUUID(), resource: randomUUID(), projectId: randomUUID(), taskId: randomUUID(),
  generation: 1, expiresAt: start + 864000000 };
const scope = { project: source.enrollment, target: source.resource, generation: 1, workflowDigest: "a".repeat(64), revision: 1 };
let root: string;
let now: number;
const clock = () => now;
const permission = "data/state/sam-automation-grant.json";
const key = randomBytes(32);
const context = () => ({ root, owner, source, clock, store: { path: join(root, "private.db"), create: true, key } });

beforeEach(async () => {
  now = start;
  root = await mkdtemp(join(tmpdir(), "review-lifecycle-"));
  await ensureHarnessRepository(root);
  for (const flag of ["ENGINEERING", "SIMULATION", "FEEDBACK", "ACTIVATION"]) vi.stubEnv("HARNESS_SAM_" + flag, "1");
  await writeJsonFile(root, "data/state/sam-feedback.json", { sessionId: owner });
  await writeJsonFile(root, "data/state/sam-engineering.json", source);
  const preview = automationReply({ kind: "watch", time: "09:00", days: "daily" }, scope, now, "UTC");
  if (preview.kind !== "preview") throw Error("No draft");
  const { draft } = preview;
  const { project, target, generation, workflowDigest } = scope;
  await writeJsonFile(root, permission, { version: 1, id: randomUUID(), owner, project, target, generation, workflowDigest,
    projectId: source.projectId, taskId: source.taskId, policyDigest: draft.policyDigest, source: draft.source,
    action: draft.action, filter: draft.filter, days: "daily", maxActive: 1, expiresAt: source.expiresAt });
  const saved = records(root, owner);
  const terms = offer(root, saved, draft, source, now);
  if (!terms.grant) throw Error(terms.reason);
  await appendRecord(root, saved, { state: "active", draft, grant: terms.grant, binding: terms.binding,
    nextRun: terms.nextRun, recordedAt: now, confirmationId: randomUUID() });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("keeps a paused receipt out of the wake path", async () => {
  const entry = confirmedEntry(root, owner, source, now)!;
  const saved = records(root, owner);
  const terms = offer(root, saved, entry.draft, source, now);
  const paused = { ...entry, grant: terms.grant!, mode: "paused" as const, confirmationId: randomUUID() };
  await appendRecord(root, saved, paused);
  expect(await confirmedReview(root, owner, clock).current(async watch => watch.id)).toBeUndefined();
});


const item = async () => (await inspectLifecycle(context()))!;
const plan = async (change: RuleChange) => (await prepareChange(context(), await item(), change))!;
const change = async (value: RuleChange) => (await applyChange(context(), await plan(value), randomUUID()))!;
const port = () => ({ ...confirmedReview(root, owner, clock), observe: async () => ({ revision: 1, waiting: true }) });
const tick = () => runWatch(context().store, port(), { kind: "clock" }, clock);

it("rejects a stale edit and a retired restore after approval withdrawal", async () => {
  const quote = await plan({ operation: "pause" });
  expect((await change({ operation: "retire" })).state).toBe("retired");
  expect(await applyChange(context(), quote, randomUUID())).toBeUndefined();
  const restore = await plan({ operation: "restore" });
  await rm(join(root, permission));
  expect(await applyChange(context(), restore, randomUUID())).toBeUndefined();
  expect(await item()).toMatchObject({ state: "revoked", allowed: [] });
});

it.each(["08:00", "10:00"])("moves only one occurrence to %s", async time => {
  const next = start + Number(time.slice(0, 2)) * 3600000 - 6 * 3600000;
  expect((await change({ operation: "next", time })).nextRun).toBe(next);
  now = Math.min(next - 1, start + 3 * 3600000);
  expect(await tick()).toBe("skipped");
  now = next;
  expect(await tick()).toBe("committed");
  now = start + 4 * 3600000;
  expect(await tick()).toBe("skipped");
  expect((await item()).nextRun).toBe(start + 27 * 3600000);
  expect((await change({ operation: "pause" })).reason).toContain("waiting");
  expect((await change({ operation: "resume" })).nextRun).toBe(start + 27 * 3600000);
});

it("requires recovery after a cycle and keeps attempts across schedule edits", async () => {
  now += 3 * 3600000;
  const id = (await item()).id;
  await runWatch(context().store, port(), { kind: "clock", chain: [id] }, clock);
  expect((await item()).state).toBe("attention");
  expect(await plan({ operation: "reschedule", time: "14:00" })).toBeUndefined();
  expect((await change({ operation: "recover" })).state).toBe("active");
  now += 86400000;
  expect(await tick()).toBe("committed");
  await change({ operation: "reschedule", time: "14:00" });
  expect(await watchLimits(context().store, port(), clock)).toMatchObject({ attempts: 1, recoveries: 1, used: 1 });
});

it("does not revive an earlier check when undoing after it ran", async () => {
  await change({ operation: "next", time: "08:00" });
  now += 7200000;
  expect(await tick()).toBe("committed");
  expect(await plan({ operation: "undo" })).toBeUndefined();
  await change({ operation: "pause" });
  await change({ operation: "resume" });
  expect((await item()).nextRun).toBe(start + 27 * 3600000);
  expect((await change({ operation: "next", time: "11:00" })).nextRun).toBe(start + 29 * 3600000);
  now += 10800000;
  expect(await tick()).toBe("skipped");
});

it.each(["pause", "retire", "revoke"] as const)("discards a result after %s during observation", async operation => {
  now += 10800000;
  const host = port();
  host.observe = async () => {
    if (operation === "revoke") {
      const saved = records(root, owner);
      await appendRecord(root, saved, { ...saved.history.at(-1)!, state: "revoked", nextRun: null, recordedAt: now });
    } else await change({ operation });
    return { revision: 1, waiting: true };
  };
  expect(await runWatch(context().store, host, { kind: "clock" }, clock)).toBe("skipped");
  expect((await item()).history.map(row => row.label)).not.toContain("Review waiting");
  expect(await tick()).toBe("skipped");
});

it("restores and undoes only explicitly approved revisions", async () => {
  const snapshot = await item();
  expect(await prepareChange(context(), { ...snapshot, id: "review" }, { operation: "retire" })).toBeUndefined();
  await change({ operation: "retire" });
  expect((await change({ operation: "restore" })).state).toBe("active");
  await change({ operation: "reschedule", time: "15:30" });
  expect((await change({ operation: "undo" })).trigger.time).toBe("09:00");
  expect((await item()).history.map(row => row.revision)).toEqual([1, 2, 3, 4, 5]);
});

it("retains a pause across renewed consent for the same review", async () => {
  now += 10800000;
  await runWatch(context().store, port(), { kind: "clock", fanout: 5 }, clock);
  expect((await item()).state).toBe("attention");
  const saved = records(root, owner);
  await appendRecord(root, saved, { ...saved.history.at(-1)!, state: "revoked", nextRun: null, recordedAt: now });
  const revoked = records(root, owner);
  const preview = automationReply({ kind: "watch", time: "15:00", days: "daily" }, scope, now, "UTC");
  if (preview.kind !== "preview") throw Error("No draft");
  const terms = offer(root, revoked, preview.draft, source, now);
  if (!terms.grant) throw Error(terms.reason);
  await appendRecord(root, revoked, { state: "active", draft: preview.draft, grant: terms.grant, binding: terms.binding,
    nextRun: terms.nextRun, recordedAt: now, confirmationId: randomUUID() });
  expect((await item()).state).toBe("attention");
  now += 21600000;
  expect(await tick()).toBe("skipped");
});

it("explains irreversible recovery and rejects undo after reopening", async () => {
  now += 10800000;
  await runWatch(context().store, port(), { kind: "clock", fanout: 5 }, clock);
  expect((await item()).state).toBe("attention");
  const receipt = await change({ operation: "recover" });
  expect(receipt.allowed).not.toContain("undo");
  expect(receipt.lastChange).toMatch(/fanout.*cannot be undone/i);
  expect(await plan({ operation: "undo" })).toBeUndefined();
  expect(await item()).toMatchObject({ state: "active", lastChange: receipt.lastChange });
});

it("rejects unchanged times and drops undo once the displaced time has elapsed", async () => {
  expect(await plan({ operation: "reschedule", time: "09:00" })).toBeUndefined();
  await change({ operation: "next", time: "10:00" });
  await change({ operation: "reschedule", time: "09:00" });
  expect((await item()).allowed).toContain("undo");
  now += 5 * 3600000;
  expect((await item()).allowed).not.toContain("undo");
});
