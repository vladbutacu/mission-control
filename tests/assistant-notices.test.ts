import { expect, it, onTestFinished } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";
import { combinedReader, proposed, morning, minute, observationBatch, visit as visitSample } from "./helpers/assistant-observations.ts";
import type { Suggestion } from "../src/assistant/service/memory/advisory.ts";

const mac = it.runIf(process.platform === "darwin");
const from = morning + minute;
const until = from + 4 * minute;
const suggestion: Suggestion = {
  lease: proposed.lease, subject: "Collect the parcel", request: "Remind me before collection closes.",
  citations: [], nextStep: "Bring the collection code.", reason: "The parcel goes back after the collection window.",
  change: { action: "save", requestId: "parcel", expectedRevision: 0,
    assertion: { kind: "commitment", owner: "user", status: "open" },
    followUp: { kind: "reminder" }, due: { from, until } },
};

async function account() {
  const input = await combinedReader();
  const { worker } = input;
  const { ref } = (await worker.read()).reviews![0]!;
  expect(await worker.adjustReview({ ref, action: "enable" }, () => true)).toBe(true);
  return input;
}

mac("keeps inferred priorities quiet and claims a confirmed reminder only once across repeated polls", async () => {
  const { worker, sync, mail, calendar } = await account();
  await sync(mail);
  await sync(calendar);
  expect(await worker.correlate({ ...proposed, priority: "important" })).toBe(true);
  const review = await worker.suggest(suggestion);
  expect(review.status).toBe("ready");
  expect((await worker.read()).notices ?? []).toHaveLength(0);
  expect((await worker.review(review.proposal!.ref, () => true)).status).toBe("saved");
  await sync(mail);
  await sync(calendar);
  expect(await worker.advanceClock(from)).toBe(true);
  const snapshot = await worker.read();
  expect(snapshot.notices).toMatchObject([{ state: "queued", from, until }]);
  const notice = snapshot.notices![0]!;
  expect(snapshot.items.some(row => row.id === notice.id && row.followUp?.kind === "reminder")).toBe(true);
  const attempt = { step: "attempt", client: "a".repeat(32), permission: "denied", ref: notice.ref } as const;
  expect(await worker.deliver(attempt, () => true)).toBeGreaterThan(0);
  expect(await worker.deliver({ ...attempt, client: "b".repeat(32) }, () => true)).toBeNull();
  const observed = (await worker.read()).notices!;
  expect(observed).toMatchObject([{ state: "attempted", permission: "denied" }]);
  expect(observed[0]!.presentedAt).toBeUndefined();
});

mac("refuses a delivered acknowledgment after removal, cancellation, a changed session or expiry", async () => {
  const { worker, launch } = await account();
  const offer = await worker.suggest(suggestion);
  expect((await worker.review(offer.proposal!.ref, () => false)).status).toBe("blocked");
  expect((await worker.read()).notices ?? []).toHaveLength(0);
  const retry = await worker.suggest(suggestion);
  expect((await worker.review(retry.proposal!.ref, () => true)).status).toBe("saved");
  const early = (await worker.read()).notices![0]!;
  const claim = { step: "attempt", ref: early.ref, client: "a".repeat(32), permission: "default" } as const;
  expect(await worker.deliver(claim, () => true)).toBeNull();
  expect(await worker.advanceClock(from)).toBe(true);
  expect(await worker.deliver(claim, () => false)).toBeNull();
  expect(await worker.deliver({ ...claim, step: "present" }, () => true)).toBeNull();
  expect(await worker.deliver(claim, () => true)).toBeGreaterThan(0);
  expect(await worker.deliver({ ...claim, step: "receive", client: "b".repeat(32) }, () => true)).toBeNull();
  expect(await worker.deliver({ ...claim, step: "receive" }, () => true)).toBeGreaterThan(0);
  const { ref } = (await worker.read()).items[0]!.followUp!;
  expect(await worker.adjustReview({ ref, action: "dismiss" }, () => true)).toBe(true);
  expect(await worker.deliver({ ...claim, step: "present" }, () => true)).toBeNull();
  await worker.stop();
  const reopened = await launch(false, until);
  expect((await reopened.read()).items).toHaveLength(0);
  expect(await reopened.deliver({ ...claim, step: "acknowledge" }, () => true)).toBeNull();
});

mac("never interprets a user reminder as permission to expand or revive an inactive schedule", async () => {
  const { worker } = await combinedReader();
  expect((await worker.suggest(suggestion)).status).toBe("blocked");
  const change = async (action: "enable" | "remove") =>
    expect(await worker.adjustReview({ ref: (await worker.read()).reviews![0]!.ref, action }, () => true)).toBe(true);
  await change("enable");
  const offer = await worker.suggest(suggestion);
  expect((await worker.review(offer.proposal!.ref, () => true)).status).toBe("saved");
  await change("remove");
  await change("enable");
  expect(await worker.advanceClock(from)).toBe(true);
  expect((await worker.read()).notices?.some(n => n.state === "queued")).toBeFalsy();
  expect((await worker.read()).items).toHaveLength(0);
});

mac("preserves the source and offset then retires the reminder when the appointment changes", async () => {
  const { worker, sync, mail } = await account();
  const time = new Date(from + 60 * minute).toISOString();
  const visit = { ...visitSample, payload: { ...visitSample.payload, start: time,
    end: new Date(from + 90 * minute).toISOString() } };
  await sync(mail);
  await sync(observationBatch("primary", [visit]));
  expect(await worker.correlate(proposed)).toBe(true);
  const { id, revision } = (await worker.read()).items[0]!;
  const anchor = { id, revision, leadMinutes: 60 };
  const propose = (leadMinutes: number) => worker.suggest({ ...suggestion, change: { ...suggestion.change!,
    followUp: { kind: "reminder", anchor: { ...anchor, leadMinutes } } } });
  expect((await propose(61)).status).toBe("blocked");
  const offer = await propose(60);
  expect(offer.proposal?.followUp).toEqual({ kind: "reminder", anchor });
  expect((await worker.review(offer.proposal!.ref, () => true)).status).toBe("saved");
  await worker.advanceClock(from);
  const n = (await worker.read()).notices![0]!;
  const attempt = { step: "attempt", client: "a".repeat(32), permission: "default", ref: n.ref } as const;
  expect(await worker.deliver(attempt, () => true)).toBeGreaterThan(0);
  await sync(observationBatch("primary", [{ ...visit, change: "delete", payload: null,
    observed: new Date(from).toISOString(), revision: "cancelled" }], 2, from));
  expect(await worker.deliver({ ...attempt, step: "receive" }, () => true)).toBeNull();
  const snapshot = await worker.read();
  expect(snapshot.items).toHaveLength(0);
  expect(snapshot.notices?.[0]?.presentedAt).toBeUndefined();
});

mac("cancels just one upcoming reminder with a fresh confirmation and preserves its commitment", async () => {
  const { worker, launch } = await account();
  const offer = await worker.suggest(suggestion);
  expect((await worker.review(offer.proposal!.ref, () => true)).status).toBe("saved");
  const pending = (await worker.read()).notices![0]!;
  expect(pending.title).toBe(suggestion.subject);
  const cancel = { ref: pending.ref, action: "stopReminder" } as const;
  expect(await worker.adjustReview(cancel, () => false)).toBe(false);
  expect(await worker.adjustReview(cancel, () => true)).toBe(true);
  expect(await worker.adjustReview(cancel, () => true)).toBe(false);
  await worker.stop();
  const restored = await launch(false, from);
  const fresh = await restored.read();
  expect(fresh.items).toHaveLength(0);
  expect(fresh.notices?.[0]?.state).toBe("withdrawn");
  expect(fresh.reviews![0]!.state).toBe("active");
  const { scope } = proposed.lease;
  expect(await restored.memory({ op: "inspect", scope, subject: suggestion.subject }, 2))
    .toMatchObject({ status: "ok", items: [{ subject: suggestion.subject }] });
});

mac("accepts a reminder proposal for the exact decision being discussed and keeps it pending", async () => {
  const { worker, sync, mail } = await account();
  const start = new Date(from + 60 * minute).toISOString();
  const visit = { ...visitSample, payload: { ...visitSample.payload, start,
    end: new Date(from + 90 * minute).toISOString() } };
  await sync(mail);
  await sync(observationBatch("primary", [visit]));
  expect(await worker.correlate(proposed)).toBe(true);
  const { id, revision } = (await worker.read()).items[0]!;
  const topic = { id, revision };
  let target = revision + 1;
  const viewer = await startPrivateViewer(worker, { reply: async () => ({
    ...suggestion, change: { ...suggestion.change!, followUp: {
      kind: "reminder", anchor: { id, revision: target, leadMinutes: 60 },
    } },
  }) });
  onTestFinished(viewer.stop);
  const post = (token: string, route: string, body?: unknown) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token,
      ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
  await (await post(token, "inbox")).json();
  const ask = () => post(token, "chat", { topic, text: "Remind me an hour before that appointment." });
  expect((await ask()).status).toBe(409);
  target = revision;
  expect((await ask()).status).toBe(204);
  const snapshot = await worker.read();
  expect(snapshot.advisories?.[0]?.proposal?.occasion).toEqual({ title: "Eye exam", start });
  expect(snapshot.notices ?? []).toHaveLength(0);
});

mac("shows the still-authorized title of a missed reminder only in protected history", async () => {
  const { worker } = await account();
  const offer = await worker.suggest(suggestion);
  expect((await worker.review(offer.proposal!.ref, () => true)).status).toBe("saved");
  await worker.advanceClock(until);
  expect((await worker.read()).notices).toMatchObject([{ state: "expired", historyLabel: suggestion.subject }]);
  expect((await worker.read()).items).toHaveLength(0);
  expect(await worker.changeSource({ ...proposed.lease, action: "pause" })).toMatchObject({ state: "paused" });
  expect((await worker.read()).notices ?? []).toHaveLength(0);
});

mac("holds approval while source coverage is incomplete and resumes only with unchanged evidence", async () => {
  const { worker, sync, mail } = await account();
  const due = { from: morning + 12 * minute, until: morning + 17 * minute };
  const entry = { ...visitSample, payload: { ...visitSample.payload,
    start: new Date(due.from + 60 * minute).toISOString(), end: new Date(due.from + 90 * minute).toISOString() } };
  await sync(mail);
  await sync(observationBatch("primary", [entry]));
  expect(await worker.correlate(proposed)).toBe(true);
  const { id, revision } = (await worker.read()).items[0]!;
  const offer = await worker.suggest({ ...suggestion, change: { ...suggestion.change!, due,
    followUp: { kind: "reminder", anchor: { id, revision, leadMinutes: 60 } } } });
  expect((await worker.review(offer.proposal!.ref, () => true)).status).toBe("saved");
  await worker.advanceClock(due.from);
  const stale = await worker.read();
  expect(stale.items).toHaveLength(0);
  expect(stale.notices).toMatchObject([{ state: "suppressed" }]);
  const attempt = { step: "attempt", ref: stale.notices![0]!.ref, client: "a".repeat(32), permission: "default" } as const;
  expect(await worker.deliver(attempt, () => true)).toBeNull();
  await sync(observationBatch("mailbox", [], 2, due.from));
  expect((await worker.read()).items).toHaveLength(0);
  await sync(observationBatch("primary", [], 2, due.from));
  expect((await worker.read()).items.filter(item => item.followUp)).toHaveLength(1);
  expect(await worker.deliver(attempt, () => true)).toBeGreaterThan(0);
});
