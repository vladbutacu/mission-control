import { reviews } from "../src/assistant/service/reviews.ts";
import { readdir } from "node:fs/promises";
import { message, minute, morning, observationBatch, proposed, visit } from "./helpers/assistant-observations.ts";
import { correlations, type DecisionChoice, type Correlation } from "../src/assistant/service/memory/correlations.ts";
import type { Source } from "../src/assistant/service/lifecycle.ts";
import type { SyncInput } from "../src/assistant/service/google-batch.ts";
import { join } from "node:path";
import { expect, it } from "vitest";
import { registerLifecycle } from "../src/assistant/service/lifecycle.ts";
import { openMemory, registerMemory, ReviewBoundary } from "../src/assistant/service/memory/store.ts";
import { withTransaction } from "../src/core/storage/transactions.ts";
import { fixture, scope } from "./helpers/assistant-memory-storage.ts";

async function setup() {
  const { options: { root, key, enrollments } } = await fixture();
  let now = morning;
  const open = (create = false, enabled = true, follow = true) => withTransaction({
    path: join(root, "registry.db"), key, migrations: [registerMemory, registerLifecycle], create,
  }, tx => openMemory(tx, root, key, create, enrollments, () => now, enabled, follow));
  return { root, enrollment: enrollments[0], open, at: (value: number) => { now = value; } };
}

it("upgrades the review store only when both readers and follow-ups are enabled", async () => {
  const { root, enrollment, open } = await setup();
  const version = async (store: Awaited<ReturnType<typeof open>>) =>
    store.withReviews(scope, ctx => ctx.tx.all("PRAGMA user_version"));
  expect(await version(await open(true, false))).toEqual([{ user_version: 7 }]);
  expect(await version(await open())).toEqual([{ user_version: 8 }]);
  const path = join(root, (await readdir(root)).find(name => name.startsWith("memory-"))!);
  await expect(withTransaction({ path, key: enrollment.key, create: false,
    migrations: Array.from({ length: 7 }, () => async () => {}) }, tx => tx.all("SELECT 1")))
    .rejects.toThrow("Unsupported transaction schema");
  await open(false, false, false);
  expect(await version(await open(false, false))).toEqual([{ user_version: 8 }]);
});

async function combined() {
  const { open, at } = await setup();
  const memory = await open(true);
  const google = memory.google(scope)!;
  await google.change("gmail", 0);
  const source: Source = { ...proposed.lease, state: "active", google: (await google.change("primary", 1))! };
  async function sync(input: SyncInput) {
    expect((await google.sync(input, new AbortController().signal, async () => true, async () => {})).state).toBe("complete");
  }
  await sync(observationBatch("mailbox", [message]));
  await sync(observationBatch("primary", [visit]));
  const check = (change?: Correlation | DecisionChoice, store = memory, current = source) =>
    store.withReviews(scope, ctx => correlations(ctx, current, change));
  return { check, sync, open, google, source, at, memory };
}

it("binds saved observations without advice and withdraws a cancelled visit after reopen", async () => {
  const { check, sync, open, at } = await combined();
  expect(await check()).toMatchObject({ items: [], nextAt: morning + 10 * minute });
  const result = await check(proposed);
  expect(result).toMatchObject({ accepted: true, items: [{ revision: 1, title: proposed.title, decision: {
    mail: { excerpt: message.payload.excerpt }, event: { title: visit.payload.title }, draft: proposed.draft,
  } }] });
  const { decision, id } = result.items[0]!;
  at(morning + 1);
  await sync(observationBatch("primary", [{ ...visit, revision: "cancelled", change: "delete", payload: null,
    observed: new Date(morning + 1).toISOString() }], 2, morning + 1));
  const stale = await check({ ref: decision.ref, action: "rate", requestId: "late" });
  expect(stale).toMatchObject({ accepted: false, items: [], history: [{ id, revision: 1, state: "withdrawn", title: proposed.title, reason: "Event cancelled" }] });
  expect(await check(undefined, await open())).toEqual(stale);
});

it("retains a private edit, rejects stale feedback and keeps a terminal choice on replay", async () => {
  const { check, open } = await combined();
  const first = (await check(proposed)).items[0]!;
  const ref = first.decision.ref;
  const body = "Good morning,\nCan we agree on Friday?";
  const edited = await check({ ref, action: "edit", body, requestId: "edit" });
  expect(edited).toMatchObject({ accepted: true, items: [{ id: first.id, revision: 2, decision: { draft: { body } } }] });
  expect((await check(proposed, await open())).items).toEqual(edited.items);
  expect((await check({ ref, action: "rate", requestId: "late" })).accepted).toBe(false);
  const rating = { ref: edited.items[0]!.decision.ref, action: "rate", requestId: "rate" } as const;
  expect(await check(rating)).toMatchObject({ accepted: true, items: [], history: [{ state: "rated" }] });
  expect((await check(rating, await open())).accepted).toBe(true);
  expect((await check({ ...rating, action: "reject" })).accepted).toBe(false);
  expect((await check(proposed, await open())).items).toEqual([]);
});

it("rotates the preview after a pause and requires both feeds to recover", async () => {
  const { check, sync, source, google } = await combined();
  const first = (await check(proposed)).items[0]!;
  await google.invalidate();
  expect((await check()).items).toEqual([]);
  const resumed = { ...source, epoch: 4 };
  await sync({ ...observationBatch("primary", [], 2), epoch: 4 });
  expect((await check(undefined, undefined, resumed)).items).toEqual([]);
  await sync({ ...observationBatch("mailbox", [], 2), epoch: 4 });
  const result = await check({ ref: first.decision.ref, requestId: "late", action: "rate" }, undefined, resumed);
  expect(result).toMatchObject({ accepted: false, items: [{ id: first.id, revision: 2 }] });
  expect(result.items[0]!.decision.ref).not.toBe(first.decision.ref);
});

it("keeps a defer through repeated input and cannot rate during incomplete coverage", async () => {
  const { check, at, sync, open } = await combined();
  const first = (await check(proposed)).items[0]!;
  const choice = { action: "defer", requestId: "later", ref: first.decision.ref } as const;
  expect(await check(choice)).toMatchObject({ accepted: true, items: [], history: [{ state: "deferred" }] });
  expect((await check(proposed, await open())).items).toEqual([]);
  const later = morning + minute * 60;
  at(later - 1);
  await sync(observationBatch("mailbox", [], 2, later - 1));
  expect(await check({ action: "rate", requestId: "stale", ref: first.decision.ref })).toMatchObject({
    accepted: false, items: [], nextAt: later - 1 + minute * 10,
  });
  await sync(observationBatch("primary", [], 2, later - 1));
  expect(await check()).toMatchObject({ items: [], nextAt: later });
  at(later);
  const reopened = (await check()).items[0]!;
  expect(reopened.id).toBe(first.id);
  expect(reopened.decision.ref).not.toBe(choice.ref);
  expect(await check({ ...choice, action: "reject", ref: reopened.decision.ref })).toMatchObject({ accepted: false });
  expect(await check({ ref: reopened.decision.ref, action: "reject", requestId: "reject" })).toMatchObject({
    accepted: true, items: [], history: [{ state: "rejected" }, { state: "deferred" }],
  });
});

it("retires the old version on correction and removes advice when a reply arrives", async () => {
  const { check, sync } = await combined();
  const first = (await check(proposed)).items[0]!;
  const updated = { ...message, revision: "4", payload: { ...message.payload, excerpt: "Please collect instead." } };
  await sync(observationBatch("mailbox", [updated], 2));
  expect(await check({ ref: first.decision.ref, requestId: "late", action: "rate" })).toMatchObject({
    accepted: false, items: [], history: [{ state: "withdrawn", reason: "Message changed" }],
  });
  const corrected = { ...proposed, mail: { ...proposed.mail, revision: "4" } };
  expect(await check(corrected)).toMatchObject({ accepted: true, items: [{ id: first.id, revision: 2,
    decision: { mail: { excerpt: "Please collect instead." } } }] });
  const reply = { ...message, id: "reply", payload: { ...message.payload, received: message.observed } };
  await sync(observationBatch("mailbox", [reply], 3));
  expect(await check(corrected)).toMatchObject({ accepted: false, items: [], history: [
    { reason: "Thread changed" }, { reason: "Message changed" },
  ] });
});

it("checks scope, versions, proposal shape, deadline and calendar timing", async () => {
  const { check, at } = await combined();
  const move = { start: visit.payload.end, end: "2027-01-07T10:00:00.000Z" };
  for (const bad of [
    { lease: { ...proposed.lease, epoch: 1 } }, { lease: { ...proposed.lease, scope: { ...scope, account: "other" } } },
    { commitment: 1 }, { event: { ...proposed.event, revision: "unknown" } },
    { event: { ...proposed.event, resource: "family" as const } }, { expiresAt: morning },
    { move: { ...move, end: move.start } }, { move: { ...move, start: "yesterday" } },
    { draft: { ...proposed.draft, recipient: "orders@example.invalid\nBCC: other@example.invalid" } },
    { send: true }, { layout: "a".repeat(2049) },
  ]) expect((await check({ ...proposed, ...bad })).accepted).toBe(false);
  const result = await check({ ...proposed, move, expiresAt: morning + 1 });
  expect(result).toMatchObject({ accepted: true, nextAt: morning + 1, items: [{ decision: { move } }] });
  at(morning + 1);
  expect(await check({ action: "rate", requestId: "late", ref: result.items[0]!.decision.ref })).toMatchObject({
    items: [], accepted: false, history: [{ state: "expired" }],
  });
});

it("scrubs the draft on revocation before another review runs", async () => {
  const { memory, google, check, open } = await combined();
  expect((await check(proposed)).accepted).toBe(true);
  await google.change("revoke", 2);
  expect(await memory.withReviews(scope, ctx => ctx.tx.all("SELECT proposal FROM correlations"))).toEqual([{ proposal: null }]);
  expect((await check(proposed, await open())).items).toEqual([]);
});

it("withdraws a forgotten reviewed commitment and its private edits in the erasure transaction", async () => {
  const { memory, check, open } = await combined();
  const shared = { lease: proposed.lease, subject: "Delivery", citations: [], request: "Keep the booking" };
  const save = { ...shared, nextStep: "Check availability", change: { action: "save", requestId: "save",
    expectedRevision: 0, assertion: { kind: "commitment", owner: "user", status: "open" } } } as const;
  const preview = await memory.advisory(save, "save", undefined);
  expect((await memory.advisory(save, "save", preview)).status).toBe("saved");
  const linked = { ...proposed, commitment: 1 };
  const item = (await check(linked)).items[0]!;
  expect(item.decision.commitment).toEqual({ subject: "Delivery", revision: 1 });
  const edit = { action: "edit", body: "Please hold.", requestId: "edit", ref: item.decision.ref } as const;
  const edited = await check(edit);
  expect(edited.accepted).toBe(true);
  const defer = { action: "defer", requestId: "wait", ref: edited.items[0]!.decision.ref } as const;
  expect((await check(defer)).history).toMatchObject([{ title: proposed.title }]);
  const forget = { ...shared, change: { action: "forget", requestId: "forget", expectedRevision: 1, target: 1 } } as const;
  const approval = await memory.advisory(forget, "forget", undefined);
  expect((await memory.advisory(forget, "forget", approval)).status).toBe("forgotten");
  expect(await memory.withReviews(scope, ctx => ctx.tx.all("SELECT proposal FROM correlations"))).toEqual([{ proposal: null }]);
  expect(await check(edit, await open())).toMatchObject({ accepted: false, items: [], history: [] });
  expect((await check(linked)).accepted).toBe(false);
});

it("binds the decision to the current grant even if the same calendar is reauthorized", async () => {
  const { google, source, check, sync } = await combined();
  const first = (await check(proposed)).items[0]!;
  const rated = await check({ ref: first.decision.ref, action: "rate", requestId: "rate" });
  expect(rated.history).toMatchObject([{ title: proposed.title }]);
  await google.change("revoke", 2);
  await google.change("gmail", 3);
  const renewed = { ...source, epoch: 5, google: (await google.change("primary", 4))! };
  await sync({ ...observationBatch("mailbox", [message]), epoch: 5 });
  await sync({ ...observationBatch("primary", [visit]), epoch: 5 });
  const result = await check({ ...proposed, lease: { scope, epoch: 5 } }, undefined, renewed);
  expect(result.accepted).toBe(true);
  expect(result.items[0]!.id).not.toBe(first.id);
  expect(result.history).toEqual([]);
});

it("limits decision freshness to the reviewed commitment window", async () => {
  const { memory, check, at } = await combined();
  const due = { from: morning, until: morning + 200 };
  const save = { lease: proposed.lease, subject: "Delivery", citations: [] as number[], request: "Keep the booking",
    nextStep: "Check availability", change: { action: "save", requestId: "save", expectedRevision: 0, due,
      assertion: { kind: "commitment", owner: "user", status: "open" } } } as const;
  const preview = await memory.advisory(save, "save", undefined);
  expect((await memory.advisory(save, "save", preview)).status).toBe("saved");
  const bound = await check({ ...proposed, commitment: 1 });
  expect(bound.nextAt).toBe(due.until);
  expect(bound.items[0]!.decision.commitment).toEqual({ subject: "Delivery", revision: 1, due });
  at(due.until);
  expect(await check({ action: "rate", requestId: "late", ref: bound.items[0]!.decision.ref })).toMatchObject({
    accepted: false, items: [], history: [{ reason: "Commitment changed" }],
  });
});

it("can cite a sole message with unknown receipt time but hides ambiguous thread ordering", async () => {
  const { check, sync } = await combined();
  const undated = { ...message, id: "undated", payload: { thread: "trip", excerpt: "Can we move the visit?" } };
  await sync(observationBatch("mailbox", [undated], 2));
  const result = await check({ ...proposed, mail: { id: undated.id, revision: undated.revision } });
  expect(result.accepted).toBe(true);
  expect(result.items[0]!.decision.mail).toEqual({ revision: "3", excerpt: "Can we move the visit?" });
  await sync(observationBatch("mailbox", [{ ...undated, id: "unplaced" }], 3));
  expect((await check()).items).toEqual([]);
});

it("rolls back a rating if coverage expires during confirmation", async () => {
  const { memory, source, check, at } = await combined();
  const first = (await check(proposed)).items[0]!;
  const rating = { ref: first.decision.ref, requestId: "slow", action: "rate" } as const;
  await expect(memory.withReviews(scope, async ctx => {
    expect((await correlations(ctx, source, rating)).accepted).toBe(true);
    at(morning + 10 * minute);
  })).rejects.toBeInstanceOf(ReviewBoundary);
  expect(await check(rating)).toMatchObject({ accepted: false, items: [], history: [] });
});

it("prevents alternate keys from duplicating live or rated evidence across restart", async () => {
  const { check, open } = await combined();
  const first = (await check(proposed)).items[0]!;
  const alias = { ...proposed, key: "another", title: "Another way to phrase this" };
  expect(await check(alias)).toMatchObject({ accepted: false, items: [first] });
  expect(await check({ action: "rate", requestId: "done", ref: first.decision.ref })).toMatchObject({
    accepted: true, items: [],
  });
  expect(await check(alias)).toMatchObject({ accepted: false, items: [] });
  expect(await check({ ...alias, key: "third" }, await open())).toMatchObject({ accepted: false, items: [] });
});

it("distinguishes history by title only and erases identifying records at thirty days", async () => {
  const { check, open, sync, at, memory } = await combined();
  const first = (await check(proposed)).items[0]!;
  await check({ action: "reject", ref: first.decision.ref, requestId: "decline" });
  await sync(observationBatch("primary", [{ ...visit, id: "pickup" }], 2));
  const other = { ...proposed, event: { ...proposed.event, id: "pickup" }, key: "pickup", title: "Delay pickup" };
  const second = (await check(other)).items[0]!;
  await check({ action: "reject", ref: second.decision.ref, requestId: "decline-other" });
  const until = morning + 30 * 86400000;
  at(until - 1);
  const page = await check(undefined, await open());
  expect(page.history).toEqual([second, first].map(({ id, revision, title }) => ({
    id, revision, title, state: "rejected", reason: "Rejected", at: morning,
  })));
  expect(page.nextAt).toBe(until);
  at(until);
  expect(await check()).toMatchObject({ history: [], nextAt: null });
  expect(await memory.withReviews(scope, ctx => ctx.tx.all("SELECT * FROM decision_history"))).toEqual([]);
});

it.each(["paused", "disconnected"] as const)("expires private labels even while %s without running checks", async state => {
  const { memory, source, check, at } = await combined();
  const [item] = (await check(proposed)).items;
  const closed = await check({ ref: item!.decision.ref, action: "rate", requestId: "private" });
  expect(closed.history).toMatchObject([{ title: proposed.title }]);
  let now = morning;
  const expiry = morning + 30 * 86400000;
  const inactive = { scope: source.scope, epoch: source.epoch + 1, state };
  const scanner = reviews(memory, async () => [inactive], { now: () => now, timer: true, automatic: true }, true);
  const titles = () => memory.withReviews(scope, ctx => ctx.tx.all("SELECT title FROM decision_history"));
  now = expiry - 1;
  at(now);
  await scanner.wake();
  expect(await titles()).toEqual([{ title: proposed.title }]);
  expect(await scanner.read()).toMatchObject({ history: [], decisions: [], schedules: [], items: [] });
  const remaining = scanner.delay();
  now = expiry;
  at(now);
  await scanner.wake();
  expect(await titles()).toEqual([]);
  expect(remaining).toBe(1);
  expect(scanner.delay()).toBeNull();
});
