import { randomBytes } from "node:crypto";
import { fingerprint, identity } from "../src/assistant/service/memory/keys.ts";
import { records, type RecordEdit, type RecordInput } from "../src/assistant/service/memory/records.ts";

import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { registerLifecycle } from "../src/assistant/service/lifecycle.ts";
import type { Resolved } from "../src/assistant/service/memory/advisory.ts";
import { openMemory, registerMemory } from "../src/assistant/service/memory/store.ts";
import { withTransaction } from "../src/core/storage/transactions.ts";
import { fact, fixture, scope } from "./helpers/assistant-memory-storage.ts";

const lease = { scope, epoch: 0 };
const day = 86400000;
const aside = (expectedRevision: number) => ({ op: "write", scope, event: {
  ...fact(expectedRevision, "").event, from: 1, assertion: { kind: "quote", speaker: "user", text: "blue umbrella" },
} } as const);

async function setup(followUps = true) {
  const { options: { root, key, enrollments } } = await fixture();
  const sibling = { scope: { ...scope, account: "other" }, key: randomBytes(32) };
  onTestFinished(() => { sibling.key.fill(0); });
  const slot = fingerprint(key, "scope", identity(scope));
  const account = { path: join(root, "memory-" + slot + ".db"), key: enrollments[0].key, create: false,
    migrations: Array.from({ length: followUps ? 8 : 6 }, () => async () => {}) };
  const registry = { path: join(root, "registry.db"), key, migrations: [registerMemory, registerLifecycle], create: false };
  let now = 5;
  const open = (create = false) => withTransaction({ ...registry, create },
    tx => openMemory(tx, root, key, create, [...enrollments, sibling], () => now, true, followUps));
  const memory = await open(true);
  async function approve(input: Resolved) {
    const proposal = await memory.advisory(input, input.subject, undefined);
    expect(proposal.status).toBe("ready");
    expect((await memory.advisory(input, input.subject, proposal)).status).toBe("saved");
  }
  await approve({ lease, subject: "plan", request: "Keep plan", citations: [], reason: "Near the station",
    change: { action: "save", requestId: "plan", expectedRevision: 0, assertion: fact(0, "west").event.assertion } });
  expect(await memory.execute(aside(1))).toMatchObject({ revision: 2 });
  return { memory, open, approve, account, registry, sibling, slot, at: (value: number) => { now = value; } };
}

it("retires stored conversation text exactly 720 hours from the original turn after restart", async () => {
  const { open, at } = await setup();
  const inspect = { op: "inspect", scope, subject: "plan" } as const;
  at(29 * day);
  expect(await (await open()).execute(inspect)).toMatchObject({ items: [{ revision: 2 }, { revision: 1 }] });
  at(30 * day + 1);
  const resumed = await open();
  expect(await resumed.execute(inspect)).toMatchObject({ items: [{ revision: 1 }] });
  const retained = await resumed.withReviews(scope, ctx => ctx.tx.all("SELECT * FROM evidence LEFT JOIN reviewed USING(revision)"));
  expect(JSON.stringify(retained)).toContain("Near the station");
  expect(JSON.stringify(retained)).not.toContain("blue umbrella");
});

function viewer(memory: Awaited<ReturnType<typeof openMemory>>) {
  const read = (input: RecordInput) => memory.withRecords(scope, ctx => {
    ctx.source = { ...lease, state: "active" };
    return records(ctx, lease, input);
  });
  async function review(edit: RecordEdit, revision = 2) {
    const input = { edit, revision, requestId: "change-" + revision };
    const preview = await read({ op: "preview", ...input });
    if (preview.kind !== "preview") throw Error("No preview: " + preview.kind);
    const confirmation = { op: "confirm", ...input, approval: preview.approval } as const;
    return { preview, confirmation, confirm: () => read(confirmation) };
  }
  return { read, review };
}

it("clears multiple eligible fragments and dependent copies after a separate confirmation", async () => {
  const { memory, open } = await setup();
  expect(await memory.execute(aside(2))).toMatchObject({ revision: 3 });
  const derived = fact(3, "derived excerpt");
  expect(await memory.execute({ ...derived, event: { ...derived.event, subject: "summary" },
    links: [{ kind: "supports", revision: 2 }] })).toMatchObject({ revision: 4 });
  const { read, review } = viewer(memory);
  const { preview, confirmation, confirm } = await review({ action: "clear" }, 4);
  expect(preview.impact).toEqual({ details: 1, history: 2, kept: 1, sources: 0, checks: 0, reminders: 0 });
  expect(await read({ ...confirmation, requestId: "other" })).toEqual({ kind: "conflict" });
  expect(await viewer(await open()).read({ op: "list" })).toMatchObject({ history: 2, saved: 1 });
  expect(await confirm()).toEqual({ kind: "receipt", action: "clear", revision: 5 });
  expect(await confirm()).toEqual({ kind: "conflict" });
  const resumed = viewer(await open());
  expect(await resumed.read({ op: "list" })).toMatchObject({ history: 0, rows: [{ revision: 1, saved: true }] });
  expect(await resumed.read({ op: "preview", edit: { action: "clear" }, revision: 5, requestId: "empty" }))
    .toEqual({ kind: "conflict" });
});

it("corrects a saved value, rejects a stale tab and includes prior details in Forget", async () => {
  const { memory, open } = await setup();
  const { read, review } = viewer(memory);
  const stale = await review({ action: "forget", target: 1 });
  const correction = await review({ action: "correct", target: 1, value: "east" });
  expect(await read({ ...correction.confirmation, edit: { action: "correct", target: 1, value: "south" } }))
    .toEqual({ kind: "conflict" });
  expect(await correction.confirm()).toMatchObject({ kind: "receipt", revision: 3 });
  expect(await stale.confirm()).toEqual({ kind: "conflict" });
  expect(await read({ op: "list", target: 3 })).toMatchObject({ rows: [
    { corrected: true, saved: true, assertion: { value: "east" } },
  ] });
  const removal = await review({ action: "forget", target: 3 }, 3);
  expect(removal.preview.impact).toMatchObject({ history: 0, details: 2 });
  expect(await removal.confirm()).toEqual({ kind: "receipt", action: "forget", revision: 4 });
  expect(await viewer(await open()).read({ op: "list" })).toMatchObject({ rows: [{ revision: 2 }] });
});

it("stops a checkpoint while retaining the abandoned commitment", async () => {
  const { approve, memory, open } = await setup();
  await approve({ lease, subject: "permit", request: "Track", citations: [], nextStep: "Check progress",
    change: { action: "save", requestId: "tracked", expectedRevision: 2,
      assertion: { kind: "commitment", owner: "user", status: "open" },
      due: { from: 55, until: 100 }, followUp: { kind: "checkpoint" } } });
  const stop = await viewer(memory).review({ action: "stop", target: 3 }, 3);
  expect(stop.preview.impact).toMatchObject({ checks: 1 });
  expect(await stop.confirm()).toMatchObject({ kind: "receipt" });
  const resumed = await open();
  expect(await resumed.withReviews(scope, ctx => ctx.tx.all("SELECT revision FROM follow_ups"))).toEqual([]);
  expect(await viewer(resumed).read({ op: "list", subject: "permit" })).toMatchObject({
    rows: [{ assertion: { status: "abandoned" } }],
  });
});

it("blocks a long read and removes the underlying copy when the expiry boundary passes", async () => {
  const { memory, at, account } = await setup();
  at(30 * day);
  await expect(memory.withRecords(scope, async ctx => {
    ctx.source = { ...lease, state: "active" };
    const result = await records(ctx, lease, { op: "list" });
    at(30 * day + 1);
    return result;
  })).rejects.toThrow();
  const physical = await withTransaction(account, tx => tx.all("SELECT assertion FROM evidence"));
  expect(JSON.stringify(physical)).not.toContain("blue umbrella");
});

it("requires a matching active enrollment and checks optional inputs without follow-ups", async () => {
  const { memory, sibling } = await setup(false);
  const { read, review } = viewer(memory);
  const other = { ...aside(0), scope: sibling.scope, event: { ...aside(0).event, scope: sibling.scope } };
  expect(await memory.execute(other)).toMatchObject({ revision: 1 });
  expect(() => memory.withReviews(scope, async () => null)).toThrow();
  expect(await read({ op: "list", before: 4 })).toEqual({ kind: "blocked" });
  expect(await read({ op: "list", revision: 1 })).toEqual({ kind: "conflict" });
  for (const source of [{ ...lease, state: "paused" }, { ...lease, state: "active", epoch: 1 },
    { ...lease, scope: sibling.scope, state: "active" }] as const) {
    expect(await memory.withRecords(scope, ctx => {
      ctx.source = source;
      return records(ctx, lease, { op: "list" });
    })).toEqual({ kind: "blocked" });
  }
  const input = { op: "preview", revision: 2, requestId: "test" } as const;
  const edit = { action: "correct", target: 1, value: "east", hidden: true } as const;
  expect(await read({ ...input, edit })).toEqual({ kind: "blocked" });
  expect(await read({ ...input, edit: { action: "correct", target: 1, value: "west" } })).toEqual({ kind: "conflict" });
  const cancellation = await review({ action: "clear" });
  expect(await read({ op: "list" })).toMatchObject({ history: 1, saved: 1 });
  expect(await cancellation.confirm()).toMatchObject({ kind: "receipt" });
  expect(await memory.execute({ op: "inspect", subject: "plan", scope: sibling.scope })).toMatchObject({
    items: [{ assertion: { text: "blue umbrella" } }],
  });
});

for (const stage of ["intent", "account", "completion"] as const) {
  it("recovers a clear interrupted before " + stage + " commit", async () => {
    const { memory, open, account, registry, slot } = await setup();
    const store = stage === "account" ? account : registry;
    const table = stage === "account" ? "deletion_seal" : "deletion_authority";
    const condition = stage === "account" ? "" : " WHEN NEW.pending IS " + (stage === "intent" ? "NOT NULL" : "NULL");
    await withTransaction(store, tx => tx.run(`CREATE TRIGGER interrupt BEFORE UPDATE ON ${table}${condition}
      BEGIN SELECT RAISE(ABORT,'interrupt'); END`));
    const { confirm } = await viewer(memory).review({ action: "clear" });
    await expect(confirm()).rejects.toThrow("interrupt");
    await withTransaction(store, tx => tx.run("DROP TRIGGER interrupt"));
    if (stage !== "intent") {
      const [row] = await withTransaction(registry, tx => tx.all<{ pending: string; seal: string }>(
        "SELECT pending,seal FROM deletion_authority WHERE slot=?", [slot]));
      expect(row!.pending).not.toContain("umbrella");
      expect(row!.seal).not.toEqual(fingerprint(account.key, "deletion", JSON.stringify([slot, row!.pending])));
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await viewer(await open()).read({ op: "list" })).toMatchObject({
        saved: 1, history: stage === "intent" ? 1 : 0, revision: stage === "intent" ? 2 : 3,
      });
    }
  });
}

it("pages from a fixed revision and expires a preview at the original deadline", async () => {
  const { memory, at } = await setup();
  for (let i = 2; i < 14; i++) expect(await memory.execute(aside(i))).toMatchObject({ revision: i + 1 });
  const { read, review } = viewer(memory);
  const page = await read({ op: "list" });
  if (page.kind !== "page") throw Error("No page");
  expect(page.rows.map(row => row.revision)).toEqual(Array.from({ length: 12 }, (_, i) => 14 - i));
  expect(page.next).toBe(3);
  expect(await read({ op: "list", before: page.next!, revision: page.revision })).toMatchObject({
    rows: [{ revision: 2, from: 1, expiresAt: day * 30 + 1 }, { revision: 1, reason: "Near the station" }],
  });
  const reviewClear = await review({ action: "clear" }, page.revision);
  at(30 * day + 1);
  expect(await reviewClear.confirm()).toEqual({ kind: "conflict" });
  expect(await read({ op: "list" })).toMatchObject({ history: 0, saved: 1 });
});

it("shows only current source labels and invalidates confirmation on provider refresh", async () => {
  const { memory } = await setup();
  const google = memory.google(scope)!;
  await google.change("gmail", 0);
  const binding = { scope, epoch: 1 };
  const token = (i: number) => String(i).repeat(64);
  const through = new Date(5).toISOString();
  const base = { state: "complete", through, items: [] } as const;
  const origin = { resource: "mailbox", id: "sensitive-reference", revision: "1" } as const;
  const message = { kind: "message", change: "upsert", id: origin.id, revision: "1", observed: through,
    payload: { thread: "thread", received: through } } as const;
  const signal = new AbortController().signal;
  const sync = (input: Parameters<typeof google.sync>[0]) => google.sync(input, signal, async () => true, async () => {});
  expect(await sync({ ...binding, resource: "mailbox",
    pages: [{ result: { ...base, items: [message], checkpoint: token(1) } }],
    inventory: { horizon: "full", start: token(1), history: [
      { checkpoint: token(1), result: { ...base, items: [], checkpoint: token(2) } },
    ] }, advice: [{ id: origin.id, revision: "1", note: "Mail" }] })).toMatchObject({ state: "complete" });
  const input = fact(2, "north");
  expect(await memory.execute({ ...input, event: { ...input.event, subject: "direction" }, origins: [origin] }))
    .toMatchObject({ revision: 3 });
  const read = (command: RecordInput) => memory.withRecords(scope, ctx => {
    ctx.source = { ...binding, state: "active" };
    return records(ctx, binding, command);
  });
  const edit = { action: "forget", target: 3 } as const;
  const request = { requestId: "remove", revision: 3, edit };
  const review = await read({ op: "preview", ...request });
  if (review.kind !== "preview") throw Error("Missing provider detail");
  expect(review).toMatchObject({ impact: { sources: 1 }, target: { origins: ["mailbox"], saved: false } });
  expect(JSON.stringify(review)).not.toContain(origin.id);
  expect(await sync({ ...binding, resource: "mailbox", advice: [], pages: [
    { checkpoint: token(2), result: { ...base, items: [], checkpoint: token(3) } },
  ] })).toMatchObject({ state: "complete" });
  expect(await read({ op: "confirm", ...request, approval: review.approval })).toEqual({ kind: "conflict" });
  await google.invalidate();
  expect(await read({ op: "list", target: 3 })).toMatchObject({ rows: [] });
});

it("removes dependent support but preserves an independent disagreement and its unrelated sources", async () => {
  const { memory } = await setup();
  const independent = fact(2, "independent");
  expect(await memory.execute({ ...independent, event: { ...independent.event, subject: "unrelated" },
    links: [{ kind: "contradicts", revision: 2 }] })).toMatchObject({ revision: 3 });
  const { review, read } = viewer(memory);
  const clear = await review({ action: "clear" }, 3);
  expect(clear.preview.impact.details).toBe(0);
  expect(await clear.confirm()).toMatchObject({ kind: "receipt" });
  expect(await read({ op: "list", target: 3 })).toMatchObject({
    rows: [{ assertion: { value: "independent" }, linkCount: 0 }],
  });
  expect(await memory.withRecords(scope, ctx => ctx.tx.all("SELECT * FROM edges"))).toEqual([]);
});

it("corrects a displayed fact even when an earlier reply relies on it", async () => {
  const { memory, open } = await setup();
  const prior = aside(2);
  expect(await memory.execute({ ...prior, event: { ...prior.event,
    assertion: { kind: "quote", speaker: "Sam", text: "Meet at the west entrance" } },
    links: [{ kind: "supports", revision: 1 }] })).toMatchObject({ revision: 3 });
  const result = await viewer(memory).review({ action: "correct", target: 1, value: "east" }, 3);
  expect(result.preview.impact).toMatchObject({ details: 1, history: 1 });
  expect(await result.confirm()).toMatchObject({ kind: "receipt", action: "correct", revision: 4 });
  const reopened = await open();
  const current = await reopened.advisory({ lease, subject: "plan", request: "Which entrance?", citations: [] },
    "after", undefined);
  expect(current).toMatchObject({ status: "ready" });
  expect(current.evidence?.map(row => row.revision).sort()).toEqual([2, 4]);
  expect(JSON.stringify(current)).not.toContain("west");
  expect(current.evidence?.find(row => row.revision === 4)?.assertion).toMatchObject({ value: "east" });
});

it("confirms one exact correction from a later page without mixing in other conversation turns", async () => {
  const { memory } = await setup();
  for (let index = 2; index < 15; index++) {
    expect(await memory.execute(aside(index))).toMatchObject({ revision: index + 1 });
  }
  const { read, review } = viewer(memory);
  expect(await read({ op: "list" })).toMatchObject({ revision: 15, next: 4, history: 14 });
  const page = await read({ op: "list", revision: 15, before: 4 });
  expect(page).toMatchObject({ rows: [{ revision: 3 }, { revision: 2 }, { revision: 1 }] });
  const result = await review({ action: "correct", target: 1, value: "south" }, 15);
  expect(await result.confirm()).toMatchObject({ kind: "receipt", revision: 16 });
  expect(await read({ op: "list", target: 16 })).toMatchObject({ rows: [{ assertion: { value: "south" } }] });
  expect(await read({ op: "list", revision: 15, before: 4 })).toEqual({ kind: "conflict" });
});

it("clears retained replies after their supporting detail became obsolete", async () => {
  const { memory, account, open } = await setup();
  const source = fact(2, "obsolete");
  const place = { ...source, event: { ...source.event, subject: "route" } };
  expect(await memory.execute(place)).toMatchObject({ revision: 3 });
  const reply = aside(3);
  expect(await memory.execute({ ...reply, event: { ...reply.event,
    assertion: { kind: "quote", speaker: "Sam", text: "Hidden retained reply" } },
    links: [{ kind: "supports", revision: 3 }] })).toMatchObject({ revision: 4 });
  const next = fact(4, "replacement");
  expect(await memory.execute({ ...next, event: { ...next.event, subject: "route" } })).toMatchObject({ revision: 5 });
  const { read, review } = viewer(memory);
  const page = await read({ op: "list" });
  expect(JSON.stringify(page)).not.toContain("Hidden retained reply");
  expect(page).toMatchObject({ history: 2 });
  const clear = await review({ action: "clear" }, 5);
  expect(clear.preview.impact).toMatchObject({ history: 2, kept: 1 });
  expect(await clear.confirm()).toMatchObject({ kind: "receipt" });
  expect(await viewer(await open()).read({ op: "list" })).toMatchObject({ saved: 1, history: 0 });
  await withTransaction(account, async tx => {
    expect(JSON.stringify(await tx.all("SELECT * FROM evidence"))).not.toContain("Hidden retained reply");
  });
});
