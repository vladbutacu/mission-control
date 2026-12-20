import { expect, it, onTestFinished } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import { fact, fixture, scope } from "./helpers/assistant-memory-storage.ts";

const mac = it.runIf(process.platform === "darwin");
const lease = { scope, epoch: 0 };
const inspect = { op: "inspect", subject: "plan", scope } as const;

async function open() {
  const { launch } = await fixture();
  const worker = await launch(true);
  expect(await worker.memory(fact(0, "South hall"))).toMatchObject({ status: "ok", revision: 1 });
  const viewer = await startPrivateViewer(worker);
  onTestFinished(viewer.stop);
  const post = (token: string, route: string, body?: unknown) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  async function connect() {
    const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
    const snapshot = await (await post(token, "inbox")).json();
    const source = snapshot.sources[0].ref;
    const record = (input: unknown) => post(token, "memory/records", input);
    const list = () => record({ op: "list", source });
    const correct = (value: string) => record({ op: "preview", source, revision: 1, edit: { action: "correct", target: 1, value } });
    const confirm = (review: string) => record({ op: "confirm", review });
    return { record, list, source, correct, confirm, lock: () => post(token, "lock") };
  }
  return { worker, connect };
}

mac("reviews the displayed memory correction and applies it only once in the originating window", async () => {
  const { worker, connect } = await open();
  const first = await connect();
  const page = await first.list();
  expect(page.status).toBe(200);
  expect(await page.json()).toMatchObject({ kind: "page", revision: 1,
    rows: [{ subject: "plan", assertion: { value: "South hall" } }] });
  const review = await first.correct("East hall");
  expect(review.status).toBe(200);
  const preview = await review.json();
  expect(preview).toMatchObject({ kind: "preview", action: "correct", target: { assertion: { value: "South hall" } }, value: "East hall" });
  expect(preview).not.toHaveProperty("approval");
  expect(preview).not.toHaveProperty("requestId");
  expect(await worker.memory(inspect)).toMatchObject({ items: [{ assertion: { value: "South hall" } }] });
  const other = await connect();
  expect((await other.confirm(preview.review)).status).toBe(409);
  expect((await first.record({ op: "confirm", review: preview.review, value: "West hall" })).status).toBe(422);
  const accepted = await first.confirm(preview.review);
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ kind: "receipt", action: "correct", revision: 2 });
  expect((await first.confirm(preview.review)).status).toBe(409);
  expect(await worker.memory(inspect)).toMatchObject({ items: [{ revision: 2, assertion: { value: "East hall" } }] });
});

mac("refuses confirmation without a displayed row, after cancellation, after supersession and on lock", async () => {
  const { worker, connect } = await open();
  const first = await connect();
  const second = await connect();
  expect((await first.correct("West hall")).status).toBe(409);
  expect((await first.record({ op: "list", source: second.source })).status).toBe(403);
  expect((await first.list()).status).toBe(200);
  expect((await second.list()).status).toBe(200);
  const rejected = await (await first.correct("West hall")).json();
  expect((await first.record({ op: "cancel", review: rejected.review })).status).toBe(204);
  expect((await first.confirm(rejected.review)).status).toBe(409);
  const earlier = await (await first.correct("West hall")).json();
  const current = await (await second.correct("North hall")).json();
  expect((await second.confirm(current.review)).status).toBe(200);
  expect((await first.confirm(earlier.review)).status).toBe(409);
  expect(await worker.memory(inspect)).toMatchObject({ items: [{ revision: 2, assertion: { value: "North hall" } }] });
  expect((await first.list()).status).toBe(200);
  const pending = await (await first.record({ op: "preview", source: first.source, revision: 2,
    edit: { action: "forget", target: 2 } })).json();
  expect(pending.review).toBeTruthy();
  expect((await first.lock()).status).toBe(204);
  expect((await first.confirm(pending.review)).status).toBe(401);
  expect(await worker.memory(inspect)).toMatchObject({ items: [{ revision: 2 }] });
});

mac("signals a single chat erasure for a confirmed memory removal", async () => {
  const { worker, connect } = await open();
  const tab = await connect();
  const events: string[] = [];
  const unsubscribe = worker.subscribe(event => { if (event) events.push(event); });
  onTestFinished(unsubscribe);
  expect((await tab.list()).status).toBe(200);
  const preview = await tab.record({ op: "preview", source: tab.source, revision: 1, edit: { action: "forget", target: 1 } });
  expect(preview.status).toBe(200);
  expect(events).toEqual([]);
  expect((await tab.confirm((await preview.json()).review)).status).toBe(200);
  expect(events).toEqual(["erase"]);
});

mac("validates the live session again before committing either edits or destructive operations", async () => {
  const { worker } = await open();
  for (const edit of [{ action: "correct", target: 1, value: "West hall" }, { action: "forget", target: 1 }] as const) {
    const request = { revision: 1, requestId: "change-" + edit.action, edit };
    const plan = await worker.manage(lease, { ...request, op: "preview" }, () => true);
    if (plan.kind !== "preview") throw Error("Preview unavailable");
    let checked = 0;
    expect(await worker.manage(lease, { ...request, op: "confirm", approval: plan.approval }, () => ++checked === 1))
      .toEqual({ kind: "blocked" });
    expect(checked).toBe(2);
    expect(await worker.memory(inspect)).toMatchObject({ revision: 1, items: [{ assertion: { value: "South hall" } }] });
  }
});

mac("blocks old grants and validates page, correction and removal fields", async () => {
  const { worker, connect } = await open();
  const a = await connect();
  const envelope = { source: a.source, op: "preview", revision: 1 };
  expect((await a.list()).status).toBe(200);
  for (const invalid of [{ op: "list", source: a.source, scope }, { op: "list", source: a.source, before: -1 },
    { op: "list", source: a.source, before: 2 }, { ...envelope, edit: { action: "clear", target: 1 } },
    { ...envelope, edit: { action: "forget", target: 0 } }, { ...envelope, edit: { action: "correct", target: 1, value: " " } },
    { ...envelope, edit: { action: "skip", target: 1 } }, { ...envelope, approval: "client", edit: { action: "forget", target: 1 } }]) {
    expect((await a.record(invalid)).status).toBe(422);
  }
  expect((await a.record({ ...envelope, edit: { action: "forget", target: 3 } })).status).toBe(409);
  const preview = await (await a.correct("East hall")).json();
  expect(await worker.changeSource({ ...lease, action: "pause" })).toMatchObject({ state: "paused" });
  expect((await a.confirm(preview.review)).status).toBe(409);
  expect((await a.list()).status).toBe(409);
  expect(await worker.changeSource({ scope, epoch: 1, action: "resume" })).toMatchObject({ state: "active" });
  expect(await worker.memory(inspect, 2)).toMatchObject({ revision: 1, items: [{ assertion: { value: "South hall" } }] });
});

mac("previews the effect on a due reminder and refuses to forget a newly linked detail without another review", async () => {
  const { options } = await fixture();
  const at = Date.UTC(2027, 0, 4, 8, 5);
  const worker = await startAdvisoryService({ ...options, create: true, syntheticGoogle: true, followUps: { at, timer: true } });
  onTestFinished(worker.stop);
  const schedule = (await worker.read()).reviews![0]!;
  expect(await worker.adjustReview({ ref: schedule.ref, action: "enable" }, () => true)).toBe(true);
  const pending = await worker.suggest({ lease, subject: "plan", citations: [], request: "Remind me about this",
    nextStep: "Check in", change: { action: "save", requestId: "arrival", expectedRevision: 0,
      assertion: { kind: "commitment", owner: "user", status: "open" },
      due: { from: at + 60000, until: at + 3600000 }, followUp: { kind: "reminder" } } });
  expect((await worker.review(pending.proposal!.ref, () => true)).status).toBe("saved");
  expect(await worker.advanceClock(at + 60000)).toBe(true);
  const viewer = await startPrivateViewer(worker);
  onTestFinished(viewer.stop);
  const post = (token: string, route: string, headers = {}) => fetch(viewer.origin + "/v1/" + route, {
    method: "POST", headers: { Origin: viewer.origin, Authorization: "Bearer " + token, ...headers },
  });
  const { token } = await (await post(viewer.issueGrant().code, "unlock")).json();
  async function prepare(action: string) {
    const { items } = await (await post(token, "inbox")).json();
    const res = await post(token, "reviews/preview", { "X-Target": items[0].followUp.ref, "X-Action": action });
    expect(res.status).toBe(200);
    return res.json();
  }
  const confirm = (review: string) => post(token, "reviews/confirm", { "X-Review": review });
  const stop = await prepare("abandon");
  expect(stop.impact).toMatchObject({ reminders: 1, details: 1 });
  expect((await post(token, "reviews/cancel", { "X-Review": stop.review })).status).toBe(204);
  const preview = await prepare("forget");
  expect(preview.impact).toMatchObject({ reminders: 1, details: 1 });
  expect(preview).not.toHaveProperty("approval");
  const extra = fact(1, "Register first");
  expect(await worker.memory({ ...extra, event: { ...extra.event, subject: "travel" },
    links: [{ kind: "supports", revision: 1 }] })).toMatchObject({ status: "ok", revision: 2 });
  expect((await confirm(preview.review)).status).toBe(409);
  expect(await worker.memory(inspect)).toMatchObject({ items: [{ revision: 1 }] });
  const updated = await prepare("forget");
  expect(updated.impact).toMatchObject({ reminders: 1, details: 2 });
  expect((await confirm(updated.review)).status).toBe(204);
  expect(await worker.memory(inspect)).toMatchObject({ items: [] });
  expect(await worker.memory({ ...inspect, subject: "travel" })).toMatchObject({ items: [] });
  expect((await worker.read()).notices ?? []).toHaveLength(0);
});

mac("retires the prior review when the viewer switches to a different memory page", async () => {
  const { worker, connect } = await open();
  const window = await connect();
  expect((await window.list()).status).toBe(200);
  const review = await (await window.correct("North hall")).json();
  const next = await window.record({ op: "list", source: window.source, subject: "another subject" });
  expect(await next.json()).toMatchObject({ rows: [] });
  expect((await window.confirm(review.review)).status).toBe(409);
  expect((await window.correct("West hall")).status).toBe(409);
  expect(await worker.memory(inspect)).toMatchObject({ revision: 1, items: [{ assertion: { value: "South hall" } }] });
});
