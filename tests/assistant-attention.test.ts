import type { CorrelationItem } from "../src/assistant/service/memory/correlations.ts";
import { initializeOrigins } from "../src/assistant/service/memory/origins.ts";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture, scope } from "./helpers/assistant-memory-storage.ts";
import { withTransaction, type Transaction } from "../src/core/storage/transactions.ts";
import type { Source } from "../src/assistant/service/lifecycle.ts";
import { followUps, registerFollowUps, respondToFollowUp, type ReviewContext } from "../src/assistant/service/memory/follow-up.ts";
import { attention, registerAttention, queueReminder, type Delivery } from "../src/assistant/service/memory/attention.ts";

const source: Source = { scope, epoch: 0, state: "active" };
const morning = Date.parse("2026-03-29T06:00:00Z");
const hour = 3600000;
const client = "a".repeat(32);

async function setup(from = morning, until = morning + hour) {
  const { options } = await fixture();
  const key = options.enrollments[0].key;
  async function schema(tx: Transaction) {
    await tx.run("CREATE TABLE evidence(revision INTEGER PRIMARY KEY, field, subject, learnedAt, starts, ends, expiresAt)");
    await tx.run("CREATE TABLE reviewed(revision INTEGER PRIMARY KEY, metadata)");
    await tx.run("CREATE TABLE edges(source, target, kind)");
    await initializeOrigins(tx);
    await registerFollowUps(tx);
    await tx.run("CREATE TABLE correlations(id, revision, proposal, hidden)");
    await registerAttention(tx);
  }
  const store = { path: join(options.root, "attention.db"), key, migrations: [schema], create: true };
  function run<T>(now: number, work: (ctx: ReviewContext) => Promise<T>) {
    return withTransaction(store, tx => work({ tx, key, now, scope, slot: "slot", reminders: true,
      current: { epoch: 1, revision: 1, cursor: null, progress: 0 } }));
  }
  await run(from - 1, async ctx => {
    await ctx.tx.run("INSERT INTO evidence VALUES(1,'field','Sensitive',0,0,NULL,NULL)");
    const due = { from, until };
    await ctx.tx.run("INSERT INTO reviewed VALUES(1,?)", [JSON.stringify({ due, followUp: { kind: "reminder" } })]);
    await ctx.tx.run("INSERT INTO follow_ups(revision,eligible,cutoff) VALUES(1,?,?)", [from, until]);
    await queueReminder(ctx, 0, 1, due);
  });
  function poll(now: number, delivery?: Delivery) {
    return run(now, async ctx => {
      const { items } = await followUps(ctx, source, delivery ? "read" : "check");
      return attention(ctx, source, { check: !delivery, state: "active", rows: items, decisions: [], ...(delivery && { delivery }) });
    });
  }
  return { run, poll };
}

it("suppresses repeated polls during quiet hours and grants just one client across the spring clock change", async () => {
  const { poll } = await setup(morning - 9 * hour);
  const first = await poll(morning - 9 * hour);
  expect(first.nextAt).toBe(morning);
  expect(first.notices[0]?.state).toBe("suppressed");
  expect(await poll(morning - 1)).toEqual(first);
  const { ref } = first.notices[0]!;
  const delivery = { ref, client, step: "attempt", permission: "denied" } as const;
  expect((await poll(morning - 1, delivery)).accepted).toBe(false);
  expect((await poll(morning)).notices[0]?.state).toBe("queued");
  const results = await Promise.all([client, "b".repeat(32)].map(value => poll(morning, { ...delivery, client: value })));
  expect(results.filter(result => result.accepted)).toHaveLength(1);
  expect((await poll(morning)).notices[0]).toMatchObject({ state: "attempted", permission: "denied" });
});

it("keeps receipts, presentation and acknowledgment distinct and rejects an expired or foreign claim", async () => {
  const { poll } = await setup();
  const { ref } = (await poll(morning)).notices[0]!;
  const request = { ref, client, step: "attempt", permission: "unavailable" } as const;
  const claim = await poll(morning, request);
  expect(claim).toMatchObject({ accepted: true, validFor: 15000, nextAt: morning + 15000 });
  expect(JSON.stringify(claim)).not.toContain(client);
  expect((await poll(morning, { ...request, step: "present" })).accepted).toBe(false);
  expect((await poll(morning, { ...request, step: "receive", client: "b".repeat(32) })).accepted).toBe(false);
  const receipt = await poll(morning + 10, { ...request, step: "receive" });
  expect(receipt).toMatchObject({ accepted: true, validFor: 14990, notices: [{ state: "received", receivedAt: morning + 10 }] });
  expect(receipt.notices[0]?.presentedAt).toBeUndefined();
  const presented = await poll(morning + 11, { ...request, step: "present" });
  expect(presented).toMatchObject({ accepted: true, notices: [{ state: "presented", presentedAt: morning + 11 }] });
  expect(presented.notices[0]?.acknowledgedAt).toBeUndefined();
  expect(await poll(morning + 20000, { ...request, step: "acknowledge" })).toMatchObject({
    accepted: true, notices: [{ state: "acknowledged", acknowledgedAt: morning + 20000 }],
  });
  expect((await poll(morning + hour, request)).accepted).toBe(false);
});

it("retains a lost receipt as uncertain without resending after reconnect", async () => {
  const { poll } = await setup();
  const { ref } = (await poll(morning)).notices[0]!;
  const request = { ref, client, step: "attempt", permission: "default" } as const;
  expect((await poll(morning, request)).accepted).toBe(true);
  expect(await poll(morning + 15000, { ...request, step: "receive" })).toMatchObject({
    accepted: false, notices: [{ state: "uncertain" }],
  });
  expect((await poll(morning + 15001, request)).accepted).toBe(false);
});

it("suppresses a paused schedule, withdraws a removed schedule and cascades forget", async () => {
  const { run, poll } = await setup();
  const before = await poll(morning - 1);
  expect(before.notices).toMatchObject([{ title: "Sensitive", account: scope.account, from: morning }]);
  const suspend = (state: "paused" | "off") => run(morning, ctx =>
    attention(ctx, source, { state, rows: [], decisions: [], check: true }));
  expect((await suspend("paused")).notices[0]?.state).toBe("suppressed");
  expect((await poll(morning)).notices[0]?.state).toBe("queued");
  expect((await suspend("off")).notices[0]?.state).toBe("withdrawn");
  expect((await poll(morning)).notices[0]?.state).toBe("withdrawn");
  await run(morning, ctx => ctx.tx.run("DELETE FROM reviewed"));
  expect((await poll(morning)).notices).toEqual([]);
});

it("drops a stale action after snooze, source epoch change or resolution", async () => {
  const { run, poll } = await setup(morning, morning + 2 * hour);
  const { ref } = (await poll(morning)).notices[0]!;
  const attempt = { ref, client, step: "attempt", permission: "granted" } as const;
  await run(morning, ctx => ctx.tx.run("UPDATE follow_ups SET eligible=?, surfaced=0", [morning + hour]));
  const later = await poll(morning);
  expect(later.notices[0]?.ref).not.toBe(ref);
  expect(later.notices[0]?.from).toBe(morning + hour);
  await poll(morning + hour);
  expect((await poll(morning + hour, attempt)).accepted).toBe(false);
  const revoked = await run(morning + hour, ctx => attention(ctx, { ...source, epoch: 1, state: "paused" },
    { state: "paused", rows: [], decisions: [], check: false }));
  expect(revoked.notices).toEqual([]);
  expect((await poll(morning + hour)).notices[0]?.state).toBe("withdrawn");
  const second = await setup();
  await second.run(morning, ctx => ctx.tx.run("DELETE FROM follow_ups"));
  expect((await second.poll(morning)).notices[0]?.state).toBe("withdrawn");
});

it("records expired quiet reminders only for 30 days and never revives one after clock rollback", async () => {
  const { poll } = await setup(morning - hour, morning);
  expect((await poll(morning - 1)).notices[0]?.state).toBe("suppressed");
  expect((await poll(morning)).notices[0]?.state).toBe("expired");
  expect((await poll(morning - 1)).notices[0]?.state).toBe("expired");
  expect((await poll(morning + 720 * hour)).notices).toEqual([]);
});

function routine(id: string, revision = 1): CorrelationItem {
  return { id, revision, title: "Private", note: "Sensitive", text: "Details",
    decision: { priority: "routine", expiresAt: morning + 72 * hour, ref: id, account: scope.account,
      mail: { revision: "a", excerpt: "Message" },
      event: { revision: "b", resource: "primary", title: "Meeting", start: "", end: "", allDay: false,
        timeZone: "Europe/Amsterdam" } } };
}

it("freezes the 08:30 briefing on a late wake and removes invalidated pointers even across restart", async () => {
  const { run } = await setup();
  const at = morning + hour / 2;
  const view = (now: number, decisions: CorrelationItem[]) => run(now, ctx =>
    attention(ctx, source, { state: "active", check: true, rows: [], decisions }));
  const items = [routine("first"), routine("second")];
  const important = routine("important");
  important.decision.priority = "important";
  const ready = await view(at - 1, [...items, important]);
  expect(ready.nextAt).toBe(at);
  const current = [...items, important, routine("later")];
  expect((await view(at + 1, current)).digest).toEqual({
    at, nextAt: at + 24 * hour, items: [{ id: "first", revision: 1 }, { id: "second", revision: 1 }],
  });
  const corrected = [routine("first", 2), routine("second")];
  expect((await view(at + 2, corrected)).digest?.items).toEqual([{ id: "second", revision: 1 }]);
  expect((await view(at + 3, current)).digest?.items).toEqual([{ id: "second", revision: 1 }]);
});

it("retires the follow-up with the grant or when a snooze leaves no usable window", async () => {
  for (const action of ["remove", "snooze"]) {
    const { run } = await setup();
    await run(morning, async ctx => {
      if (action === "snooze") await ctx.tx.run("UPDATE follow_ups SET eligible=cutoff");
      const result = await attention(ctx, source, { state: action === "remove" ? "off" : "active",
        check: true, rows: [], decisions: [] });
      expect(result.notices[0]?.state).toBe("withdrawn");
      expect(await ctx.tx.all("SELECT revision FROM follow_ups")).toEqual([]);
    });
  }
});

it("fences the presentation transaction against the original claim even as acknowledgment remains available", async () => {
  const { poll, run } = await setup();
  const { ref } = (await poll(morning)).notices[0]!;
  const request = { ref, client, step: "attempt", permission: "denied" } as const;
  await poll(morning, request);
  await poll(morning + 10, { ...request, step: "receive" });
  await run(morning + 14999, async ctx => {
    const { items } = await followUps(ctx, source, "read");
    const result = await attention(ctx, source, { state: "active", check: false, decisions: [], rows: items,
      delivery: { ...request, step: "present" } });
    expect(result.accepted).toBe(true);
    expect(ctx.validUntil).toBe(morning + 15000);
  });
});

it("limits claims at 22:00 and waits through the autumn clock change", async () => {
  const closes = Date.parse("2026-10-24T20:00:00Z");
  const opens = Date.parse("2026-10-25T07:00:00Z");
  const { poll } = await setup(closes - 1, opens + hour);
  const { ref } = (await poll(closes - 1)).notices[0]!;
  const request = { ref, client, step: "attempt", permission: "default" } as const;
  expect((await poll(closes - 1, request)).validFor).toBe(1);
  expect((await poll(closes, { ...request, step: "receive" })).accepted).toBe(false);
  expect((await poll(opens, request)).accepted).toBe(false);
  const waiting = await setup(closes, opens + hour);
  expect((await waiting.poll(closes)).nextAt).toBe(opens);
  expect((await waiting.poll(opens)).notices[0]?.state).toBe("queued");
});

async function snoozed(steps: Delivery["step"][]) {
  const { poll, run } = await setup(morning, morning + 3 * hour);
  const old = (await poll(morning)).notices[0]!;
  for (const [offset, step] of steps.entries()) {
    expect((await poll(morning + offset, { step, ref: old.ref, client, permission: "denied" })).accepted).toBe(true);
  }
  const at = morning + 100;
  const result = await run(at, async ctx => {
    const { items } = await followUps(ctx, source, "read");
    const ref = items[0]!.followUp.ref;
    expect(await respondToFollowUp(ctx, source, ref, "snooze")).toBe(true);
    expect(await respondToFollowUp(ctx, source, ref, "snooze")).toBe(false);
    return attention(ctx, source, { state: "active", check: true, rows: [], decisions: [] });
  });
  return { poll, run, old, at, result };
}

it("retains acknowledged delivery evidence across a reviewed snooze and reopen", async () => {
  const { poll, old, at, result } = await snoozed(["attempt", "receive", "present", "acknowledge"]);
  const past = { ...old, historyOnly: true, state: "acknowledged", permission: "denied",
    attemptedAt: morning, receivedAt: morning + 1, presentedAt: morning + 2, acknowledgedAt: morning + 3 };
  expect(result.notices[1]).toEqual(past);
  const fresh = result.notices[0]!;
  expect(fresh).toMatchObject({ state: "queued", from: at + hour });
  expect(fresh.ref).not.toBe(old.ref);
  expect(fresh.attemptedAt).toBeUndefined();
  expect((await poll(at + hour)).notices[1]).toEqual(past);
  const attempt = { step: "attempt", client, permission: "denied", ref: old.ref } as const;
  expect((await poll(at + hour, attempt)).accepted).toBe(false);
  expect((await poll(at + hour, { ...attempt, ref: fresh.ref })).accepted).toBe(true);
  expect((await poll(at + hour + 1)).notices[1]).toEqual(past);
});

it("retains preliminary receipts as uncertain until the history deadline even when paused", async () => {
  const { run, result, old, at } = await snoozed(["attempt", "receive"]);
  expect(result.notices[1]).toEqual({ ...old, historyOnly: true, state: "uncertain", permission: "denied",
    attemptedAt: morning, receivedAt: morning + 1 });
  const expires = at + 720 * hour;
  const paused = (now: number) => run(now, ctx => attention(ctx, { ...source, state: "paused" },
    { state: "paused", check: false, decisions: [], rows: [] }));
  expect(await paused(expires - 1)).toMatchObject({ notices: [], nextAt: expires });
  expect((await paused(expires)).nextAt).toBe(morning + 723 * hour);
  expect(await run(expires, ctx => ctx.tx.all("SELECT * FROM reminder_history"))).toEqual([]);
});

it("erases snoozed delivery history on forget or revocation", async () => {
  for (const action of ["forget", "revoke", "remove"]) {
    const { run, at, result } = await snoozed(["attempt"]);
    expect(result.notices[1]).toMatchObject({ historyOnly: true, state: "uncertain" });
    await run(at, async ctx => {
      if (action === "forget") await ctx.tx.run("DELETE FROM reviewed");
      else await attention(ctx, action === "revoke" ? { ...source, epoch: 1 } : source,
        { state: action === "remove" ? "off" : "active", check: true, decisions: [], rows: [] });
      expect(await ctx.tx.all("SELECT * FROM reminder_history")).toEqual([]);
    });
  }
});
