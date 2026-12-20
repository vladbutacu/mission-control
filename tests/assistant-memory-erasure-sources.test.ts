import { expect, it, onTestFinished } from "vitest";
import { fact, fixture, scope } from "./helpers/assistant-memory-storage.ts";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import type { Observation, SyncInput } from "../src/assistant/service/google-batch.ts";

const mac = it.runIf(process.platform === "darwin");
const signal = new AbortController().signal;
const through = "2026-12-10T12:00:00.000Z";
const token = (n: number) => String(n).padStart(64, "0");
const mail = { scope, epoch: 1, resource: "mailbox" } as const;
const origins = ["first", "second"].map(id => ({ resource: mail.resource, id, revision: "1" }));
const inspect = { op: "inspect", scope, subject: "plan" } as const;
function inventory(): SyncInput {
  const items: Observation[] = origins.map(({ id, revision }) => ({
    kind: "message", change: "upsert", id, revision, observed: through,
    payload: { thread: id, received: through, excerpt: id },
  }));
  return { ...mail, pages: [{ result: { state: "complete", items, through, checkpoint: token(1) } }],
    inventory: { horizon: "full", start: token(1), history: [
      { checkpoint: token(1), result: { state: "complete", items: [], through, checkpoint: token(2) } },
    ] }, advice: items.map(({ id, revision }) => ({ id, revision, note: id })) };
}

async function setup(at = Date.parse(through)) {
  const { options } = await fixture();
  async function launch(create = false, stamp = at) {
    const worker = await startAdvisoryService({ ...options, create, syntheticGoogle: true,
      followUps: { at: stamp, timer: false } });
    onTestFinished(() => worker.stop());
    return worker;
  }
  const worker = await launch(true);
  await worker.changeSource({ scope, epoch: 0, action: "gmail" });
  expect(await worker.syncGoogle(inventory(), signal)).toMatchObject({ state: "complete", count: 2 });
  return { worker, launch };
}

mac("retains a fact supported by a second email and forgets both sources", async () => {
  const { worker, launch } = await setup();
  expect(await worker.memory({ ...fact(0, "west"), origins }, 1)).toMatchObject({ revision: 1 });
  expect(await worker.syncGoogle({ ...mail, advice: [], pages: [{ checkpoint: token(2),
    result: { state: "complete", checkpoint: token(3), through, items: [
      { kind: "message", id: "first", revision: "2", change: "delete", payload: null, observed: through },
    ] } }] }, signal)).toMatchObject({ count: 1 });
  expect(await worker.inbox()).toMatchObject([{ note: "second" }]);
  expect(await worker.memory(inspect, 1)).toMatchObject({ items: [{ assertion: { value: "west" } }] });
  const proposal = await worker.suggest({ lease: { scope, epoch: 1 }, request: "Where is the plan?",
    subject: "plan", citations: [], change: { action: "forget", target: 1, expectedRevision: 1, requestId: "remove" } });
  expect(proposal.status).toBe("ready");
  expect(await worker.review(proposal.proposal!.ref, () => true)).toMatchObject({ status: "forgotten" });
  expect(await worker.inbox()).toEqual([]);
  await worker.stop();
  const next = await launch();
  expect(await next.changeSource({ scope, epoch: 1, action: "revoke" })).toMatchObject({ epoch: 2 });
  expect(await next.changeSource({ scope, epoch: 2, action: "gmail" })).toMatchObject({ epoch: 3 });
  expect(await next.syncGoogle({ ...inventory(), epoch: 3 }, signal)).toMatchObject({ state: "complete", count: 0 });
  expect(await next.inbox()).toEqual([]);
  const fresh = { ...origins[0]!, revision: "3" };
  expect(await next.syncGoogle({ ...mail, epoch: 3, advice: [{ id: "first", revision: "3", note: "fresh" }],
    pages: [{ checkpoint: token(2), result: { state: "complete", checkpoint: token(3), through, items: [
      { kind: "message", id: "first", revision: "3", change: "upsert", observed: through,
        payload: { thread: "first", received: through, excerpt: "fresh" } },
    ] } }] }, signal)).toMatchObject({ count: 1 });
  expect(await next.inbox()).toMatchObject([{ note: "fresh" }]);
  expect(await next.memory({ ...fact(2, "north"), origins: [fresh] }, 3)).toMatchObject({ revision: 3 });
});

mac("rejects malformed, stale, unsupported and incomplete observations", async () => {
  const { worker } = await setup();
  const origin = origins[0]!;
  for (const refs of [[], [origin, origin], [{ ...origin, revision: "2" }], [{ ...origin, id: "unknown" }],
    [{ ...origin, resource: "family" as const }], [{ ...origin, forged: true }]]) {
    expect(await worker.memory({ ...fact(0, "west"), origins: refs }, 1)).toEqual({ status: "blocked" });
  }
  const base = fact(0, "west");
  expect(await worker.memory({ ...base, origins, event: { ...base.event,
    assertion: { kind: "quote", speaker: "user", text: "west" } } }, 1)).toEqual({ status: "blocked" });
  expect(await worker.memory({ ...base, origins }, 0)).toEqual({ status: "blocked" });
  expect(await worker.memory({ ...base, origins }, 1)).toMatchObject({ revision: 1 });
  expect(await worker.syncGoogle({ ...mail, advice: [], pages: [
    { checkpoint: token(2), result: { state: "blocked", reason: "reset" } },
  ] }, signal)).toMatchObject({ reason: "reset" });
  expect(await worker.memory(inspect, 1)).toMatchObject({ items: [] });
  expect(await worker.memory({ ...base, origins }, 1)).toEqual({ status: "blocked" });
  expect(await worker.syncGoogle(inventory(), signal)).toMatchObject({ count: 2 });
  expect(await worker.memory(inspect, 1)).toMatchObject({ items: [{ revision: 1 }] });
  await worker.changeSource({ scope, epoch: 1, action: "revoke" });
  expect(await worker.memory(inspect, 2)).toMatchObject({ items: [] });
});

mac("expires repeated provider revisions at first local ingestion plus 720 hours across restart", async () => {
  const at = Date.parse(through);
  const limit = at + 720 * 3600000;
  const { worker, launch } = await setup(at);
  expect(await worker.memory({ ...fact(0, "west"), origins }, 1)).toMatchObject({ revision: 1 });
  await worker.advanceClock(limit - 1);
  const observed = new Date(limit - 1).toISOString();
  const items = origins.map(({ id, revision }) => ({ kind: "message", change: "upsert", id, revision, observed,
    payload: { thread: id, received: through, excerpt: id } } as const));
  expect(await worker.syncGoogle({ ...mail, advice: inventory().advice, pages: [{ checkpoint: token(2),
    result: { state: "complete", checkpoint: token(3), through: observed, items } }] }, signal)).toMatchObject({ count: 2 });
  expect(await worker.inbox()).toHaveLength(2);
  await worker.stop();
  const next = await launch(false, limit);
  expect(await next.inbox()).toEqual([]);
  expect(await next.memory(inspect, 1)).toMatchObject({ items: [] });
  expect(await next.syncGoogle({ ...mail, advice: inventory().advice, pages: [{ checkpoint: token(3),
    result: { state: "complete", checkpoint: token(4), through: observed, items } }] }, signal)).toMatchObject({ count: 0 });
});

mac("requires fresh provider coverage for origin writes and retrieval", async () => {
  const at = Date.parse(through);
  const { worker } = await setup(at);
  expect(await worker.memory({ ...fact(0, "west"), origins }, 1)).toMatchObject({ revision: 1 });
  expect(await worker.advanceClock(at + 600000)).toBe(true);
  expect(await worker.memory(inspect, 1)).toMatchObject({ items: [] });
  expect(await worker.memory({ ...fact(1, "east"), origins }, 1)).toMatchObject({ status: "blocked" });
});

async function reminded(cited: number) {
  const { worker, launch } = await setup();
  const { ref } = (await worker.read()).reviews![0]!;
  expect(await worker.adjustReview({ ref, action: "enable" }, () => true)).toBe(true);
  for (const [index, topic, support] of [
    [0, "plan", [origins[0]!]], [1, "key", [origins[0]!]], [2, "independent", origins],
  ] as const) {
    const row = fact(index, "west");
    expect(await worker.memory({ ...row, event: { ...row.event, subject: topic }, origins: [...support] }, 1))
      .toMatchObject({ status: "ok", revision: index + 1 });
  }
  const at = Date.parse(through) + 60000;
  const lease = { scope, epoch: 1 };
  const pending = await worker.suggest({ lease, subject: "collection", request: "Remind me", nextStep: "Bring it",
    citations: [cited], change: { action: "save", requestId: "collection", expectedRevision: 3,
      assertion: { kind: "commitment", owner: "user", status: "open" },
      due: { from: at, until: at + 60000 }, followUp: { kind: "reminder" } } });
  expect(pending.status).toBe("ready");
  expect(await worker.review(pending.proposal!.ref, () => true)).toMatchObject({ status: "saved", revision: 4 });
  return { worker, launch, lease, at };
}

mac("counts the last shared mail origin and the dependent reminder before confirming Forget", async () => {
  const { worker, lease, launch, at } = await reminded(2);
  const review = await worker.suggest({ lease, subject: "plan", citations: [], request: "Forget that",
    change: { action: "forget", target: 1, expectedRevision: 4, requestId: "remove" } });
  expect(review.status).toBe("ready");
  expect(review.proposal?.impact).toMatchObject({ details: 3, sources: 1, reminders: 1, kept: 0 });
  expect(await worker.memory({ ...inspect, subject: "key" }, 1)).toMatchObject({ items: [{ revision: 2 }] });
  expect(await worker.review(review.proposal!.ref, () => true)).toMatchObject({ status: "forgotten" });
  await worker.stop();
  const reopened = await launch(false, at);
  for (const subject of ["plan", "key", "collection"]) {
    expect(await reopened.memory({ ...inspect, subject }, 1)).toMatchObject({ items: [] });
  }
  expect(await reopened.memory({ ...inspect, subject: "independent" }, 1)).toMatchObject({ items: [{ revision: 3 }] });
  expect((await reopened.read()).notices ?? []).toHaveLength(0);
  expect(await reopened.inbox()).toMatchObject([{ note: "second" }]);
});

mac("binds a conversational correction to the reminders that depend on the old value", async () => {
  const { worker, lease } = await reminded(1);
  const review = await worker.suggest({ lease, subject: "plan", citations: [], request: "Correct the entrance",
    change: { action: "correct", target: 1, expectedRevision: 4, requestId: "correct",
      assertion: fact(4, "east").event.assertion } });
  expect(review.status).toBe("ready");
  expect(review.proposal?.impact).toMatchObject({ details: 2, sources: 0, reminders: 1 });
  const queued = (await worker.read()).notices![0]!;
  expect(queued.state).toBe("queued");
  expect(await worker.adjustReview({ ref: queued.ref, action: "stopReminder" }, () => true)).toBe(true);
  expect((await worker.review(review.proposal!.ref, () => true)).status).toBe("conflict");
  expect(await worker.memory(inspect, 1)).toMatchObject({ items: [{ revision: 1, assertion: { value: "west" } }] });
});
