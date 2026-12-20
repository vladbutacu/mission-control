import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import { followUps, respondToFollowUp } from "../src/assistant/service/memory/follow-up.ts";
import { join } from "node:path";
import { expect, it } from "vitest";
import { registerLifecycle, type Source } from "../src/assistant/service/lifecycle.ts";
import type { Resolved } from "../src/assistant/service/memory/advisory.ts";
import { openMemory, registerMemory } from "../src/assistant/service/memory/store.ts";
import { withTransaction } from "../src/core/storage/transactions.ts";
import { fixture, scope } from "./helpers/assistant-memory-storage.ts";

const lease = { scope, epoch: 0 };
const source: Source = { ...lease, state: "active" };
const assertion = { kind: "commitment", owner: "user", status: "open" } as const;
const checkpoint: Resolved = {
  lease, subject: "Permit", request: "Track permit", citations: [], nextStep: "Check availability",
  change: { action: "save", requestId: "permit", expectedRevision: 0, assertion,
    due: { from: 100, until: 200 }, followUp: { kind: "checkpoint" } },
};
async function setup() {
  const { options: { root, key, enrollments } } = await fixture();
  let now = 50;
  const open = (create = false, enabled = true) => withTransaction({
    path: join(root, "registry.db"), key, migrations: [registerMemory, registerLifecycle], create,
  }, tx => openMemory(tx, root, key, create, enrollments, () => now, enabled, enabled));
  const memory = await open(true);
  async function approve(input: Resolved) {
    const proposal = await memory.advisory(input, input.subject, undefined);
    expect(proposal.status).toBe("ready");
    expect((await memory.advisory(input, input.subject, proposal)).status).toBe("saved");
  }
  return { memory, open, approve, at: (value: number) => { now = value; } };
}

it("stores the agreed checkpoint only after confirmation and selects it at the due instant", async () => {
  const { memory, approve, at } = await setup();
  await approve(checkpoint);
  const check = () => memory.withReviews(scope, ctx => followUps(ctx, source, "check"));
  expect(await check()).toMatchObject({ items: [], nextAt: 100, examined: 0 });
  at(100);
  expect(await check()).toMatchObject({ items: [{ revision: 1, title: "Permit", note: "Check availability" }],
    nextAt: 200, examined: 1 });
});

const hour = 3600000;
const due = { from: 100, until: hour * 3 };
async function promiseSetup() {
  const state = await setup();
  const { memory } = state;
  const google = memory.google(scope)!;
  const googleSource: Source = { ...source, epoch: 1, google: (await google.change("gmail", 0))! };
  const binding = { scope, epoch: 1 };
  let cursor = 0;
  const iso = (time: number) => new Date(time).toISOString();
  async function sync(time: number, reply: boolean | "delete" | "other" = false) {
    const through = iso(time);
    const token = (index: number) => String(index).repeat(64);
    const initial = cursor === 0;
    const message = { id: initial ? "anchor" : "reply", revision: "1", kind: "message", change: "upsert",
      observed: through, payload: { thread: reply === "other" ? "other" : "permit", received: through } } as const;
    const result = { state: "complete", through, checkpoint: token(cursor + 1), items: reply === "delete"
      ? [{ ...message, revision: "2", change: "delete" as const, payload: null }] : initial || reply ? [message] : [] } as const;
    const response = await google.sync({ ...binding, resource: "mailbox", pages: [{
      ...(!initial && { checkpoint: token(cursor) }), result: { ...result, items: [...result.items] } }],
      ...(initial && { inventory: { horizon: "full", start: token(1), history: [
        { checkpoint: token(1), result: { ...result, checkpoint: token(2), items: [] } }] } }),
      advice: initial ? [{ id: "anchor", revision: "1", note: "Track the permit" }] : [] },
    new AbortController().signal, async () => true, async () => {});
    expect(response.state).toBe("complete");
    cursor += initial ? 2 : 1;
  }
  await sync(50);
  const { reference, revision } = (await google.project(1)).items[0]!.provenance!;
  const input: Resolved = { ...checkpoint, lease: binding, change: { ...checkpoint.change!, due,
    followUp: { kind: "promise", reference, revision } } };
  await state.approve(input);
  const check = (mode: "read" | "check" | "paused" = "check", store = memory) =>
    store.withReviews(scope, ctx => followUps(ctx, googleSource, mode));
  return { ...state, googleSource, google, check, sync, reference };
}

it("checks complete thread history, including a reply without advice, across restarts", async () => {
  const { at, open, check, sync, reference, google } = await promiseSetup();
  at(100);
  expect(await check()).toMatchObject({ nextAt: 101, items: [] });
  at(101);
  expect(await check()).toMatchObject({ waiting: true, items: [] });
  await sync(100);
  expect((await check("read")).items).toEqual([]);
  const first = await check();
  expect(first).toMatchObject({ waiting: false, nextAt: 100 + 2 * 5 * 60000, items: [
    { followUp: { reference, sourceRevision: "1", through: "1970-01-01T00:00:00.100Z", dueAt: 100 } }] });
  for (let i = 0; i < 2; i++) expect(await check("check", await open())).toEqual(first);
  await google.invalidate();
  expect(await check("read")).toMatchObject({ waiting: true, items: [] });
  at(102);
  await sync(102);
  const restored = (await check()).items[0]!;
  expect(restored.id).toBe(first.items[0]!.id);
  expect(restored.followUp.ref).not.toBe(first.items[0]!.followUp.ref);
  at(103);
  await sync(103, true);
  expect((await google.project(1)).items).toHaveLength(1);
  expect((await check("read")).items).toEqual([]);
  expect((await check("check", await open())).items).toEqual([]);
});

it("uses the reviewed prerequisite's elapsed lead time and invalidates it on completion", async () => {
  const { memory, approve, at } = await setup();
  await approve(checkpoint);
  const requires = [{ revision: 1, kind: "requires" as const }];
  const input: Resolved = { ...checkpoint, subject: "Open shop", citations: [1], change: { ...checkpoint.change!,
    requestId: "shop", expectedRevision: 1, links: requires, due: { ...due, from: hour + 110 },
    followUp: { kind: "prerequisite", leadMinutes: 60 } } };
  await approve(input);
  await approve({ ...input, subject: "Unknown", change: { ...input.change!, requestId: "later",
    expectedRevision: 2, followUp: { kind: "prerequisite" } } });
  const check = () => memory.withReviews(scope, ctx => followUps(ctx, source, "check"));
  at(100);
  expect(await check()).toMatchObject({ nextAt: 110 });
  at(110);
  const { items } = await check();
  expect(items).toHaveLength(2);
  expect(items[1]).toMatchObject({ followUp: { dueAt: 110, target: hour + 110, prerequisite: "Permit", leadMinutes: 60 } });
  expect(await memory.withReviews(scope, ctx => respondToFollowUp(ctx, source, items[0]!.followUp.ref, "handled"))).toBe(true);
  expect((await check()).items).toEqual([]);
  at(hour + 110);
  expect((await check()).items).toEqual([]);
});

it("treats a deleted reply during sleep as uncertain coverage", async () => {
  const { at, sync, check } = await promiseSetup();
  at(101);
  expect(await check("read")).toMatchObject({ waiting: true, items: [] });
  await sync(100, true);
  await sync(101, "delete");
  expect(await check()).toMatchObject({ waiting: true, items: [] });
});

it("refuses a previously prepared promise at the second missed poll", async () => {
  const { memory, at, reference } = await promiseSetup();
  const input: Resolved = { ...checkpoint, subject: "Second", lease: { scope, epoch: 1 },
    change: { ...checkpoint.change!, requestId: "second", expectedRevision: 1, due,
      followUp: { kind: "promise", revision: "1", reference } } };
  const cutoff = 50 + 10 * 60000;
  at(cutoff - 1);
  const preview = await memory.advisory(input, "proposal", undefined);
  expect(preview.status).toBe("ready");
  at(cutoff);
  await expect(memory.advisory(input, "proposal", preview)).rejects.toThrow();
  expect(await memory.execute({ op: "inspect", scope, subject: "Second" })).toMatchObject({ revision: 1, items: [] });
});

it("withholds a silence claim at the second missed five-minute poll and restores it on catch-up", async () => {
  const { at, sync, check } = await promiseSetup();
  at(101);
  await sync(100);
  expect((await check()).items).toHaveLength(1);
  const missed = 100 + 2 * 5 * 60000;
  at(missed - 1);
  expect((await check("read")).items).toHaveLength(1);
  at(missed);
  expect(await check("read")).toMatchObject({ waiting: true, items: [] });
  await sync(missed);
  expect((await check()).items).toHaveLength(1);
});

it("persists a missed coverage floor, fences future coverage and stays quiet after an hour", async () => {
  const { at, open, sync, check, memory, googleSource } = await promiseSetup();
  at(110);
  await sync(100);
  expect(await memory.withReviews(scope, ctx => followUps({ ...ctx, reconcileAfter: 105 }, googleSource, "check")))
    .toMatchObject({ waiting: true, items: [] });
  expect(await check("check", await open())).toMatchObject({ waiting: true, items: [] });
  await sync(111);
  expect(await check()).toMatchObject({ waiting: true, items: [] });
  at(111);
  expect((await check()).items).toHaveLength(1);
  at(hour + 112);
  expect(await check("read")).toMatchObject({ waiting: true, items: [] });
  await sync(hour + 112);
  expect((await check()).items).toHaveLength(1);
  at(due.until);
  expect(await check()).toMatchObject({ waiting: false, items: [], nextAt: null });
});

it("does not revive a promise under a replaced grant, even with cached coverage", async () => {
  const { at, open, sync, check, google, googleSource } = await promiseSetup();
  at(101);
  await sync(100);
  expect((await check()).items).toHaveLength(1);
  const permissions = await google.change("primary", 1);
  expect(permissions?.gmail).toBe(true);
  const replacement = { ...googleSource, epoch: 2, google: permissions! };
  const restarted = await open();
  expect((await restarted.withReviews(scope, ctx => followUps(ctx, replacement, "check"))).items).toEqual([]);
});

it.each(["handled", "abandon", "dismiss", "forget"] as const)("persists %s and consumes the exact action once", async action => {
  const { memory, open, approve, at } = await setup();
  await approve(checkpoint);
  at(100);
  const page = await memory.withReviews(scope, ctx => followUps(ctx, source, "check"));
  const respond = () => memory.withReviews(scope, ctx => respondToFollowUp(ctx, source, page.items[0]!.followUp.ref, action));
  expect(await respond()).toBe(true);
  expect(await respond()).toBe(false);
  const restarted = await open();
  expect((await restarted.withReviews(scope, ctx => followUps(ctx, source, "check"))).items).toEqual([]);
  const inspection = await restarted.execute({ scope, op: "inspect", subject: "Permit" });
  if (action === "forget") {
    expect(inspection).toMatchObject({ items: [] });
    await restarted.withReviews(scope, async ({ tx }) => {
      for (const table of ["reviewed", "follow_ups", "jobs"]) expect(await tx.all("SELECT * FROM " + table)).toEqual([]);
    });
  } else {
    const status = action === "handled" ? "complete" : action === "abandon" ? "abandoned" : "open";
    expect(inspection).toMatchObject({ items: [{ assertion: { status } }] });
  }
});

it("requires a fresh check after pause, then honors snooze until the elapsed hour", async () => {
  const { memory, open, at, approve } = await setup();
  await approve({ ...checkpoint, change: { ...checkpoint.change!, due } });
  at(100);
  const check = (mode: "read" | "check" | "paused") => memory.withReviews(scope, ctx => followUps(ctx, source, mode));
  const first = (await check("check")).items[0]!;
  expect((await check("paused")).items).toEqual([]);
  expect((await check("read")).items).toEqual([]);
  const fresh = (await check("check")).items[0]!;
  expect(fresh.id).toBe(first.id);
  const snooze = (ref: string) => memory.withReviews(scope, ctx => respondToFollowUp(ctx, source, ref, "snooze"));
  expect(await snooze(first.followUp.ref)).toBe(false);
  expect(await snooze(fresh.followUp.ref)).toBe(true);
  at(hour + 99);
  expect(await check("check")).toMatchObject({ nextAt: hour + 100, items: [] });
  at(hour + 100);
  const resumed = await open();
  expect((await resumed.withReviews(scope, ctx => followUps(ctx, source, "check"))).items[0]?.id).toBe(first.id);
  expect(await snooze(fresh.followUp.ref)).toBe(false);
});

it("can reopen an upgraded account with the feature disabled without granting follow-up controls", async () => {
  const { open, approve, at } = await setup();
  await approve(checkpoint);
  at(100);
  const disabled = await open(false, false);
  expect((await disabled.execute({ scope, op: "inspect", subject: "Permit" })).status).toBe("ok");
  expect(() => disabled.withReviews(scope, ctx => followUps(ctx, source, "check"))).toThrow();
  await expect(disabled.advisory({ ...checkpoint, subject: "Other", change: { ...checkpoint.change!,
    requestId: "disabled", expectedRevision: 1 } }, "disabled", undefined)).rejects.toThrow();
  expect(await disabled.advisory({ lease, subject: "Permit", request: "Read", citations: [] }, "query", undefined))
    .toMatchObject({ status: "ready", evidence: [{ revision: 1 }] });
  expect(await disabled.execute({ op: "write", scope, event: { scope, assertion, subject: "Other",
    requestId: "different", expectedRevision: 1, from: 100, until: null } })).toMatchObject({ status: "ok" });
  const restored = await open();
  expect((await restored.withReviews(scope, ctx => followUps(ctx, source, "check"))).items).toHaveLength(1);
});

it("keeps a known unrelated deletion out of the reviewed thread", async () => {
  const { at, sync, check } = await promiseSetup();
  at(101);
  await sync(100, "other");
  await sync(101, "delete");
  expect((await check()).items).toHaveLength(1);
});

it("withholds absence for an unbound tombstone", async () => {
  const { at, sync, check } = await promiseSetup();
  at(101);
  await sync(101, "delete");
  expect(await check()).toMatchObject({ waiting: true, items: [] });
});

it("does not schedule an unconfirmed proposal, unbound evidence or an unreviewed prerequisite", async () => {
  const { memory, at } = await setup();
  const proposal = await memory.advisory(checkpoint, "pending", undefined);
  expect(proposal.proposal?.followUp).toEqual({ kind: "checkpoint" });
  at(100);
  expect((await memory.withReviews(scope, ctx => followUps(ctx, source, "check"))).items).toEqual([]);
  const invalid = [
    { kind: "promise", revision: "4", reference: "missing" },
    { kind: "checkpoint", command: "untrusted" },
    { kind: "prerequisite", leadMinutes: 1 },
  ] as const;
  for (const followUp of invalid) {
    await expect(memory.advisory({ ...checkpoint, change: { ...checkpoint.change!,
      followUp } }, "test", undefined)).rejects.toThrow();
  }
  expect(await memory.execute({ scope, op: "write", event: { scope, assertion, subject: "Unreviewed",
    requestId: "raw", expectedRevision: 0, from: 50, until: null } })).toMatchObject({ status: "ok" });
  await expect(memory.advisory({ ...checkpoint, citations: [1], change: { ...checkpoint.change!,
    due: { ...due, from: hour }, expectedRevision: 1, links: [{ kind: "requires", revision: 1 }],
    followUp: { kind: "prerequisite", leadMinutes: 20 } } }, "test", undefined)).rejects.toThrow();
});

it("discards snoozed work completed by phone before wake", async () => {
  const { at, open, sync, check, memory, googleSource, approve } = await promiseSetup();
  at(101);
  await sync(100);
  const first = (await check()).items[0]!;
  expect(await memory.withReviews(scope,
    ctx => respondToFollowUp(ctx, googleSource, first.followUp.ref, "snooze"))).toBe(true);
  at(120);
  await approve({ ...checkpoint, lease: { scope, epoch: 1 }, change: { action: "correct", expectedRevision: 1,
    requestId: "phone", target: 1, assertion: { ...assertion, status: "complete" } } });
  expect(await check()).toMatchObject({ items: [], nextAt: null });
  at(hour + 102);
  await sync(hour + 102);
  expect(await check("check", await open())).toMatchObject({ items: [], examined: 0 });
});

it("fences an action that crosses the cutoff inside its transaction", async () => {
  const { at, memory, approve } = await setup();
  await approve(checkpoint);
  at(199);
  const first = await memory.withReviews(scope, ctx => followUps(ctx, source, "check"));
  await expect(memory.withReviews(scope, async ctx => {
    const accepted = await respondToFollowUp(ctx, source, first.items[0]!.followUp.ref, "handled");
    at(200);
    return accepted;
  })).rejects.toThrow();
  expect(await memory.execute({ op: "inspect", scope, subject: "Permit" }))
    .toMatchObject({ items: [{ assertion: { status: "open" } }] });
});

it.runIf(process.platform === "darwin")("keeps a confirmed future review out of Inbox until requested", async () => {
  const { options } = await fixture();
  const worker = await startAdvisoryService({ ...options, create: true, followUps: { at: 50, timer: true } });
  try {
    const proposal = await worker.suggest(checkpoint);
    expect(proposal.status).toBe("ready");
    expect((await worker.read()).advisories).toHaveLength(1);
    expect((await worker.review(proposal.proposal!.ref, () => true)).status).toBe("saved");
    const page = await worker.read();
    expect(page.items).toEqual([]);
    expect(page.advisories ?? []).toEqual([]);
    expect(await worker.suggest({ subject: "Permit", request: "Show my permit", citations: [], lease }))
      .toMatchObject({ evidence: [{ followUp: { kind: "checkpoint" } }] });
  } finally {
    await worker.stop();
  }
});

it("checks each due page in order and excludes unrelated future work", async () => {
  const { approve, memory, at } = await setup();
  for (let n = 0; n < 28; n++) {
    await approve({ ...checkpoint, subject: "Task " + n, change: { ...checkpoint.change!,
      requestId: "task-" + n, expectedRevision: n, due: { from: n === 27 ? 101 : 100, until: 200 } } });
  }
  at(100);
  const page = await memory.withReviews(scope, ctx => followUps(ctx, source, "check"));
  expect(page.examined).toBe(27);
  expect(page.items.map(row => row.revision)).toEqual(Array.from({ length: 27 }, (_, i) => i + 1));
  expect(page.nextAt).toBe(101);
});
