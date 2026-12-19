import { randomBytes } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { startAdvisoryService, startPrivateViewer } from "../src/assistant/service/supervisor.ts";
import { fact, fixture, scope } from "./helpers/assistant-memory-storage.ts";
import { combinedReader, proposed, morning, minute, observationBatch, visit } from "./helpers/assistant-observations.ts";

const mac = it.runIf(process.platform === "darwin");
const lease = { scope, epoch: 0 };
const second = { ...scope, account: "studio" };

function pause() {
  let resume!: () => void;
  const wait = new Promise<void>(resolve => { resume = resolve; });
  return { wait, resume };
}

async function pair() {
  const { options } = await fixture();
  const key = randomBytes(32);
  const enrollments = [...options.enrollments, { scope: second, key }];
  const worker = await startAdvisoryService({ ...options, create: true, enrollments });
  onTestFinished(async () => { await worker.stop(); key.fill(0); });
  return { worker, enrollments };
}

mac("cancels a delayed summary on Forget even if it reads a fresh write cursor", async () => {
  const { worker } = await pair();
  const marker = "Retired detail";
  expect(await worker.memory(fact(0, marker))).toMatchObject({ status: "ok" });
  const a = pause(), b = pause(), done = pause();
  const signals: AbortSignal[] = [];
  function begin(account: typeof scope, started: ReturnType<typeof pause>) {
    return worker.runScoped({ scope: account, epoch: 0 }, async signal => {
      signals.push(signal);
      const read = { op: "inspect", subject: "plan", scope: account } as const;
      const before = await worker.memory(read);
      if (before.status !== "ok" || before.op !== "inspect") throw Error("Read unavailable");
      started.resume();
      await done.wait;
      const after = await worker.memory(read);
      if (after.status !== "ok" || after.op !== "inspect") throw Error("Read unavailable");
      const copy = fact(after.revision, JSON.stringify(before.items));
      return { ...copy, scope: account, event: { ...copy.event, scope: account, subject: "Summary" } };
    });
  }
  const first = begin(scope, a);
  const sibling = begin(second, b);
  try {
    await Promise.all([a.wait, b.wait]);
    const preview = await worker.suggest({ lease, subject: "plan", request: "Forget this", citations: [],
      change: { action: "forget", target: 1, expectedRevision: 1, requestId: "remove" } });
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    expect(await worker.review(preview.proposal!.ref, () => true)).toMatchObject({ status: "forgotten" });
    done.resume();
    expect(await first).toEqual({ status: "blocked" });
    expect(await sibling).toMatchObject({ status: "ok" });
    expect(signals.filter(signal => signal.aborted)).toHaveLength(1);
    expect(await worker.memory({ op: "inspect", scope, subject: "Summary" })).toMatchObject({ items: [] });
  } finally { done.resume(); await Promise.allSettled([first, sibling]); }
});

mac("retires the held key only on committed purge and keeps unrelated owners usable", async () => {
  const { worker, enrollments } = await pair();
  const first = enrollments[0]!.key, secondKey = enrollments[1]!.key;
  const before = Buffer.from(secondKey);
  onTestFinished(() => { before.fill(0); });
  expect(await worker.changeSource({ ...lease, action: "purge" })).toBeNull();
  expect(await worker.changeSource({ ...lease, action: "disconnect" })).toMatchObject({ state: "disconnected" });
  expect(first.some(Boolean)).toBe(true);
  expect(await worker.changeSource({ scope, epoch: 1, action: "purge" })).toMatchObject({ state: "deleting" });
  expect(first.every(byte => byte === 0)).toBe(true);
  expect(secondKey.equals(before)).toBe(true);
  expect(await worker.changeSource({ scope, epoch: 2, action: "finish" })).toMatchObject({ state: "removed" });
  expect((await worker.memory({ op: "inspect", subject: "plan", scope: second })).status).toBe("ok");
});

mac("an approved reminder inherits its decision's commitment for erasure across restart", async () => {
  const { worker, launch, sync, mail, calendar } = await combinedReader();
  const { ref } = (await worker.read()).reviews![0]!;
  expect(await worker.adjustReview({ ref, action: "enable" }, () => true)).toBe(true);
  await sync(mail);
  await sync(calendar);
  const commitment = { kind: "commitment", owner: "user", status: "open" } as const;
  const input = { lease: proposed.lease, subject: "Orchid stall", request: "Keep it", citations: [] };
  const save = await worker.suggest({ ...input, change: { action: "save", expectedRevision: 0,
    requestId: "stall", assertion: commitment } });
  expect((await worker.review(save.proposal!.ref, () => true)).status).toBe("saved");
  expect(await worker.correlate({ ...proposed, commitment: 1 })).toBe(true);
  const { id, revision } = (await worker.read()).items.find(row => row.decision)!;
  const subject = "Leave for the Orchid stall";
  const from = morning + minute;
  const leadMinutes = (Date.parse(visit.payload.start) - from) / minute;
  const remind = await worker.suggest({ ...input, subject, request: "Remind me", nextStep: "Bring an orchid",
    change: { action: "save", requestId: "remind", assertion: commitment, expectedRevision: 1,
      due: { from, until: from + minute }, followUp: { kind: "reminder", anchor: { id, revision, leadMinutes } } } });
  expect((await worker.review(remind.proposal!.ref, () => true)).status).toBe("saved");
  expect(await worker.advanceClock(from)).toBe(true);
  const relay = { ref: (await worker.read()).notices![0]!.ref, client: "f".repeat(32), permission: "denied" as const };
  expect(await worker.deliver({ ...relay, step: "attempt" }, () => true)).toBeGreaterThan(0);
  const removal = await worker.suggest({ ...input, request: "Forget the location", change: { action: "forget", target: 1,
    expectedRevision: 2, requestId: "remove" } });
  expect((await worker.review(removal.proposal!.ref, () => true)).status).toBe("forgotten");
  expect(await worker.deliver({ ...relay, step: "receive" }, () => true)).toBeNull();
  await worker.stop();
  const after = await launch(false, from);
  expect(await after.memory({ op: "inspect", subject, scope }, 2)).toMatchObject({ items: [] });
  expect(await after.memory({ op: "due", scope }, 2)).toMatchObject({ jobs: [] });
  expect((await after.read()).notices ?? []).toEqual([]);
});

mac("forget cancels an active unscoped chat supplier and refuses its stale answer", async () => {
  const { launch } = await fixture();
  const worker = await launch(true);
  await worker.memory(fact(0, "Sunflower gate"));
  const preview = await worker.suggest({ lease, subject: "plan", request: "Forget the entrance.", citations: [],
    change: { action: "forget", target: 1, expectedRevision: 1, requestId: "remove" } });
  const held = pause(), done = pause();
  let signal: AbortSignal | undefined;
  const viewer = await startPrivateViewer(worker, { reply: async (_message, current) => {
    signal = current;
    held.resume();
    await done.wait;
    return { subject: "Sunflower gate", lease, citations: [] };
  } });
  onTestFinished(viewer.stop);
  const post = (route: string, token: string, body?: string) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body && { body }),
  });
  const { token } = await (await post("unlock", viewer.issueGrant().code)).json();
  const pending = post("chat", token, JSON.stringify({ text: "Which gate?" }));
  try {
    await held.wait;
    expect(signal?.aborted).toBe(false);
    expect((await worker.review(preview.proposal!.ref, () => true)).status).toBe("forgotten");
    expect(signal?.aborted).toBe(true);
    done.resume();
    expect((await pending).status).toBe(409);
    expect(await (await post("inbox", token)).text()).not.toContain("Sunflower gate");
  } finally { done.resume(); await pending; }
});

mac.each([["plan", 1], ["Opal pier 0", 2]] as const)(
  "forget follows message references through a promised reply, a reminder and decision history from %s", async (subject, target) => {
  const { worker, launch, sync, mail, calendar } = await combinedReader();
  const { ref } = (await worker.read()).reviews![0]!;
  expect(await worker.adjustReview({ ref, action: "enable" }, () => true)).toBe(true);
  await sync({ ...mail, advice: [{ ...proposed.mail, title: "Meet at the pier", note: "Opal pier" }] });
  await sync(calendar);
  const origins = [{ resource: "mailbox", ...proposed.mail }] as const;
  expect(await worker.memory({ ...fact(0, "Opal pier"), origins }, 2)).toMatchObject({ revision: 1 });
  expect(await worker.correlate({ ...proposed, title: "Reschedule at Opal pier" })).toBe(true);
  const before = await worker.read();
  const { reference, revision } = before.items.find(row => row.provenance)!.provenance!;
  const decision = before.items.find(row => row.decision)!;
  const from = morning + minute;
  const leadMinutes = (Date.parse(visit.payload.start) - from) / minute;
  const base = { lease: proposed.lease, request: "Keep it", citations: [] };
  const assertion = { kind: "commitment", owner: "user", status: "open" } as const;
  const entries = [
    { kind: "promise", reference, revision },
    { kind: "reminder", anchor: { id: decision.id, revision: decision.revision, leadMinutes } },
  ] as const;
  for (const [index, followUp] of entries.entries()) {
    const plan = await worker.suggest({ ...base, subject: "Opal pier " + index, nextStep: "Check in",
      change: { action: "save", requestId: "check" + index, assertion, expectedRevision: index + 1,
        due: { from, until: from + minute }, followUp } });
    expect((await worker.review(plan.proposal!.ref, () => true)).status).toBe("saved");
  }
  expect(await worker.chooseDecision({ action: "rate", requestId: "rating", ref: decision.decision!.ref }, () => true)).toBe(true);
  expect((await worker.read()).history).toMatchObject([{ title: "Reschedule at Opal pier" }]);
  const removal = await worker.suggest({ ...base, subject, change: { action: "forget", target,
    expectedRevision: 3, requestId: "remove" } });
  expect((await worker.review(removal.proposal!.ref, () => true)).status).toBe("forgotten");
  await worker.stop();
  const after = await launch(false, from);
  for (const index of [0, 1]) {
    expect(await after.memory({ op: "inspect", subject: "Opal pier " + index, scope }, 2)).toMatchObject({ items: [] });
  }
  expect(await after.memory({ op: "due", scope }, 2)).toMatchObject({ jobs: [] });
  const result = await after.read();
  expect(result.history ?? []).toEqual([]);
  expect(result.coverage?.find(record => record.resource === "primary")?.count).toBe(1);
  expect(result.coverage?.find(record => record.resource === "mailbox")?.count).toBe(0);
  expect(JSON.stringify(result)).not.toContain("Opal pier");
  expect(await after.changeSource({ scope, epoch: 2, action: "revoke" })).toMatchObject({ epoch: 3 });
  expect(await after.changeSource({ scope, epoch: 3, action: "gmail" })).toMatchObject({ epoch: 4 });
  expect(await after.syncGoogle({ ...mail, epoch: 4 }, AbortSignal.timeout(3000))).toMatchObject({ state: "complete", count: 0 });
});

mac("counts the loss of current support without deleting a recoverable calendar source", async () => {
  const { worker, sync, mail, calendar } = await combinedReader();
  await sync(mail);
  await sync(calendar);
  const origin = { resource: "mailbox", ...proposed.mail } as const;
  const row = fact(1, "south");
  expect(await worker.memory({ ...fact(0, "west"), origins: [origin] }, 2)).toMatchObject({ revision: 1 });
  expect(await worker.memory({ ...row, event: { ...row.event, subject: "key" },
    origins: [origin, proposed.event] }, 2)).toMatchObject({ revision: 2 });
  const { ref } = (await worker.read()).reviews![0]!;
  expect(await worker.adjustReview({ ref, action: "enable" }, () => true)).toBe(true);
  const pending = await worker.suggest({ lease: proposed.lease, subject: "collection", request: "Remind me",
    nextStep: "Bring it", citations: [2], change: { action: "save", requestId: "collection", expectedRevision: 2,
      assertion: { kind: "commitment", owner: "user", status: "open" },
      due: { from: morning + 40 * minute, until: morning + 50 * minute }, followUp: { kind: "reminder" } } });
  expect(pending.status).toBe("ready");
  expect(await worker.review(pending.proposal!.ref, () => true)).toMatchObject({ status: "saved", revision: 3 });

  const later = morning + 11 * minute;
  expect(await worker.advanceClock(later)).toBe(true);
  await sync(observationBatch("mailbox", [], 2, later));
  const read = (subject: string) => worker.memory({ op: "inspect", subject, scope }, 2);
  expect(await read("key")).toMatchObject({ items: [{ revision: 2 }] });
  expect(await read("collection")).toMatchObject({ items: [{ revision: 3 }] });
  const review = await worker.suggest({ lease: proposed.lease, request: "Forget that", subject: "plan", citations: [],
    change: { action: "forget", target: 1, expectedRevision: 3, requestId: "drop" } });
  expect(review.status).toBe("ready");
  expect(review.proposal?.impact).toMatchObject({ details: 3, sources: 1, reminders: 1, kept: 0 });
  expect(await worker.review(review.proposal!.ref, () => true)).toMatchObject({ status: "forgotten" });
  for (const subject of ["key", "collection"]) expect(await read(subject)).toMatchObject({ items: [] });
  await sync(observationBatch("primary", [], 2, later));
  expect(await read("key")).toMatchObject({ items: [{ revision: 2 }] });
  expect(await read("collection")).toMatchObject({ items: [{ revision: 3 }] });
  expect(await read("plan")).toMatchObject({ items: [] });
});
