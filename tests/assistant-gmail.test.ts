import { expect, it, onTestFinished } from "vitest";
import { fixture, scope } from "./helpers/assistant-memory-storage.ts";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import type { Page, SyncInput } from "../src/assistant/service/google-batch.ts";

const mac = it.runIf(process.platform === "darwin");
const signal = new AbortController().signal;
const through = "2026-12-10T12:00:00.000Z";
const token = (n: number) => n.toString(16).padStart(64, "0");
const message = (n: number, revision = "1") => ({
  kind: "message", change: "upsert", id: "m" + n, revision, observed: through,
  payload: { thread: "thread", received: through, excerpt: "Synthetic evidence" },
} as const);
const mail = { scope, epoch: 1, resource: "mailbox" } as const;
function batch(): SyncInput {
  const pages: Page[] = [];
  for (let offset = 0; offset < 37; offset += 10) {
    const items = Array.from({ length: Math.min(10, 37 - offset) }, (_, i) => message(offset + i));
    pages.push({ ...(offset && { page: token(offset) }), result: offset < 30
      ? { state: "more", items, nextPage: token(offset + 10) }
      : { state: "complete", items, through, checkpoint: token(40) } });
  }
  pages.splice(2, 0, pages[1]!);
  return { ...mail, pages, inventory: { horizon: "full", start: token(40), history: [
    { checkpoint: token(40), result: { state: "complete", items: [], through, checkpoint: token(40) } },
  ] }, advice: [{ id: "m36", revision: "1", note: "Review delivery", title: "Delivery" }] };
}

async function setup() {
  const { options } = await fixture();
  async function launch(create: boolean) {
    const worker = await startAdvisoryService({ ...options, create, syntheticGoogle: true });
    onTestFinished(() => worker.stop());
    return worker;
  }
  const worker = await launch(true);
  await worker.changeSource({ scope, epoch: 0, action: "gmail" });
  return { worker, restart: () => launch(false) };
}

mac("reconciles 37 messages once despite duplicate delivery and cursor expiry", async () => {
  const { worker } = await setup();
  expect(await worker.syncGoogle(batch(), signal)).toMatchObject({ state: "complete", count: 37, checkpoint: token(40) });
  const { items } = await worker.read();
  expect(items).toMatchObject([{ title: "Delivery", provenance: { observed: through, resource: "mailbox" } }]);
  expect(await worker.inbox()).toMatchObject([{ id: items[0]!.id, provenance: items[0]!.provenance }]);
  expect(await worker.syncGoogle({ ...mail, pages: [{ checkpoint: token(40), result: { state: "blocked", reason: "reset" } }], advice: [] }, signal))
    .toMatchObject({ state: "blocked", reason: "reset" });
  expect(await worker.read()).toMatchObject({ items: [], coverage: [{ count: 37, gap: true }] });
  expect(await worker.syncGoogle(batch(), signal)).toMatchObject({ state: "complete", count: 37 });
});

function delta(previous: number, items: Extract<Page["result"], {state:"complete"}>["items"]): SyncInput {
  return { ...mail, advice: [], pages: [{ checkpoint: token(previous),
    result: { state: "complete", items, through, checkpoint: token(previous + 1) } }] };
}

mac("survives interruption during a later page and recovers arrivals without advancing partial progress", async () => {
  const { worker, restart } = await setup();
  const first = batch();
  first.pages[4]!.delayMs = 900;
  const pending = worker.syncGoogle(first, signal);
  await new Promise(resolve => setTimeout(resolve, 200));
  process.kill(worker.pid, "SIGKILL");
  await worker.exited;
  expect(await pending).toMatchObject({ state: "blocked" });
  const next = await restart();
  expect(await next.read()).toMatchObject({ coverage: [{ gap: true, through: null, count: 0 }] });
  const initial = await next.syncGoogle(batch(), signal);
  const arrival = delta(40, [message(37)]);
  arrival.advice.push({ id: "m37", revision: "1", note: "Check arrival" });
  const arrived = await next.syncGoogle(arrival, signal);
  expect(arrived).toMatchObject({ state: "complete", count: 38 });
  const { items } = await next.read();
  expect(items).toHaveLength(2);
  expect(items[1]!.id).not.toBe(items[0]!.id);
  expect(items[1]!.provenance?.thread).toBe(items[0]!.provenance?.thread);
  expect(items[1]!.provenance?.thread).not.toBe("thread");
  expect(await next.syncGoogle(delta(41, [message(37, "2")]), signal)).toMatchObject({ count: 38 });
  expect(await next.inbox()).toHaveLength(1);
  const withdrawn = await next.syncGoogle(delta(42, [{ ...message(36, "3"), change: "delete", payload: null }]), signal);
  expect(await next.inbox()).toEqual([]);
  const reset = await next.syncGoogle({ ...mail, advice: [], pages: [
    { checkpoint: token(43), result: { state: "blocked", reason: "reset" } },
  ] }, signal);
  const stale = await next.syncGoogle(batch(), signal);
  expect(stale.state).toBe("blocked");
  const gap = (await next.read()).coverage;
  expect(gap).toMatchObject([{ count: 37, through, gap: true }]);
  console.info(JSON.stringify({ pages: first.pages.map(p => p.result.state === "blocked" ? 0 : p.result.items.length),
    initial, arrived, withdrawn, reset, stale, gap }));
});

mac("suppresses late completion after cancellation and honors retry-after across restart", async () => {
  const { worker, restart } = await setup();
  const input = batch();
  input.pages[1]!.delayMs = 200;
  expect(await worker.syncGoogle(input, AbortSignal.timeout(80))).toMatchObject({ state: "blocked" });
  expect(await worker.read()).toMatchObject({ coverage: [{ count: 0, gap: true }] });
  expect(await worker.syncGoogle({ ...mail, advice: [], pages: [
    { result: { state: "blocked", reason: "retry", retryAfterMs: 60000 } },
  ] }, signal)).toMatchObject({ retryAfterMs: 60000 });
  await worker.stop();
  expect(await (await restart()).syncGoogle(batch(), signal)).toMatchObject({ state: "blocked", reason: "retry" });
});

mac("isolates a healthy Calendar reader during a mailbox gap and fences both on shared denial", async () => {
  const { worker } = await setup();
  const calendar: SyncInput = { scope, epoch: 2, resource: "primary", advice: [], pages: [
    { calendar: "primary", result: { state: "complete", items: [], through, checkpoint: token(9) } },
  ], inventory: { horizon: "full", start: token(9), history: [
    { calendar: "primary", checkpoint: token(9), result: { state: "complete", items: [], through, checkpoint: token(9) } },
  ] } };
  await worker.changeSource({ scope, epoch: 1, action: "primary" });
  expect(await worker.syncGoogle(calendar, signal)).toMatchObject({ state: "complete" });
  expect(await worker.syncGoogle(batch(), signal)).toMatchObject({ reason: "denied" });
  const input = { ...batch(), epoch: 2 };
  expect(await worker.syncGoogle(input, signal)).toMatchObject({ count: 37 });
  const failure = { ...mail, epoch: 2, advice: [], pages: [{ checkpoint: token(40),
    result: { state: "blocked", reason: "reset" } }] } satisfies SyncInput;
  await worker.syncGoogle(failure, signal);
  expect(await worker.read()).toMatchObject({ health: { mode: "blocked" }, coverage: [
    { resource: "mailbox", gap: true }, { resource: "primary", gap: false, through },
  ] });
  expect(await worker.health()).toMatchObject({ mode: "blocked" });
  await worker.syncGoogle({ ...mail, epoch: 2, advice: [], pages: [{ result: { state: "blocked", reason: "denied" } }] }, signal);
  expect(await worker.sources()).toMatchObject([{ epoch: 3, google: { reauthorize: true } }]);
  expect(await worker.inbox()).toEqual([]);
});

mac("rejects malformed, reordered, cyclic and incomplete transcripts without accepting provider advice", async () => {
  const { worker } = await setup();
  const { pages } = batch();
  const head = pages[0]!;
  const bad = { ...message(0), note: "provider proposal" };
  for (const frames of [[head], [pages[1]!], [head, pages[4]!],
    [head, { page: token(10), result: head.result }],
    [{ result: { state: "complete", items: [bad], through, checkpoint: token(1) } }],
    [{ result: { state: "complete", items: [message(0)], through, checkpoint: "bad" } }]] as Page[][]) {
    expect(await worker.syncGoogle({ ...mail, pages: frames, advice: [] }, signal)).toMatchObject({ state: "blocked" });
    expect(await worker.read()).toMatchObject({ items: [], coverage: [{ gap: true, count: 0 }] });
  }
  expect(await worker.syncGoogle(batch(), signal)).toMatchObject({ count: 37 });
});

mac("fences an old decision after replacement, pause, withdrawal and grant loss", async () => {
  const { worker } = await setup();
  const current = async () => (await worker.read()).items[0]!;
  await worker.syncGoogle(batch(), signal);
  const first = await current();
  const updated = { id: "m36", revision: "1", note: "Check windows" };
  for (const previous of [40, 41]) {
    const replay = delta(previous, [message(36)]);
    replay.advice.push(updated);
    await worker.syncGoogle(replay, signal);
    expect(await current()).toMatchObject({ id: first.id, revision: first.revision + 1, note: updated.note });
  }
  const changed = await current();
  await worker.syncGoogle(delta(42, [{ ...message(36, "2"), change: "delete", payload: null }]), signal);
  expect(await worker.inbox()).toEqual([]);
  await worker.syncGoogle({ ...delta(43, [message(36, "3")]), advice: [{ ...updated, revision: "3" }] }, signal);
  const restored = await current();
  expect(restored.revision).toBeGreaterThan(changed.revision);
  await worker.changeSource({ scope, epoch: 1, action: "pause" });
  expect(await worker.inbox()).toEqual([]);
  await worker.changeSource({ scope, epoch: 2, action: "resume" });
  expect(await worker.read()).toMatchObject({ items: [], coverage: [{ gap: true, count: 37 }] });
  await worker.syncGoogle({ ...delta(44, []), epoch: 3 }, signal);
  const resumed = await current();
  expect(resumed.id).not.toBe(restored.id);
  expect(resumed.provenance?.reference).toBe(first.provenance?.reference);
  await worker.changeSource({ scope, epoch: 3, action: "revoke" });
  expect(await worker.inbox()).toEqual([]);
  await worker.changeSource({ scope, epoch: 4, action: "gmail" });
  await worker.syncGoogle({ ...batch(), epoch: 5 }, signal);
  expect((await current()).id).not.toBe(first.id);
});

mac("replays a lost completion receipt after restart without applying the page twice", async () => {
  const { worker, restart } = await setup();
  const receipt = await worker.syncGoogle(batch(), signal);
  const snapshot = await worker.read();
  await worker.stop();
  const next = await restart();
  expect(await next.syncGoogle(batch(), signal)).toEqual(receipt);
  expect((await next.read()).items).toEqual(snapshot.items);
  expect((await next.read()).coverage).toEqual(snapshot.coverage);
  const conflict = batch();
  conflict.advice[0]!.note = "Different suggestion";
  expect(await next.syncGoogle(conflict, signal)).toMatchObject({ state: "blocked" });
  expect(await next.inbox()).toEqual([]);
});

mac("invalidates only authorized coverage on undeliverable transcripts", async () => {
  const { worker } = await setup();
  await worker.syncGoogle(batch(), signal);
  const huge = delta(40, [message(36)]);
  huge.advice.push({ id: "m36", revision: "1", note: "x".repeat(1024 * 1024) });
  await worker.syncGoogle({ ...huge, epoch: 0 }, signal);
  await worker.syncGoogle({ ...huge, resource: "primary" }, signal);
  await worker.syncGoogle(huge, AbortSignal.abort());
  expect(await worker.inbox()).toHaveLength(1);
  expect(await worker.syncGoogle(huge, signal)).toMatchObject({ state: "blocked", reason: "invalid" });
  expect(await worker.read()).toMatchObject({ items: [], coverage: [{ gap: true, count: 37 }] });
  await worker.syncGoogle(delta(40, []), signal);
  expect(await worker.inbox()).toHaveLength(1);
  const cyclic = delta(41, []);
  Object.assign(cyclic.pages[0]!, { nested: cyclic });
  expect(await worker.syncGoogle(cyclic, signal)).toMatchObject({ state: "blocked", reason: "invalid" });
  expect(await worker.inbox()).toHaveLength(0);
});

mac("requires a complete inventory horizon and catches new arrivals before publishing", async () => {
  const { worker } = await setup();
  const input = batch();
  const history = delta(40, [message(37)]).pages;
  const inventory = { horizon: "full", start: token(40), history } as const;
  const full = { ...input, inventory, advice: [...input.advice, { id: "m37", revision: "1", note: "New arrival" }] };
  expect(await worker.syncGoogle(full, signal)).toMatchObject({ state: "complete", count: 38, checkpoint: token(41) });
  expect(await worker.inbox()).toHaveLength(2);
  const reset = { ...mail, advice: [], pages: [
    { checkpoint: token(41), result: { state: "blocked", reason: "reset" } },
  ] } satisfies SyncInput;
  await worker.syncGoogle(reset, signal);
  expect(await worker.syncGoogle({ ...full, inventory: { ...inventory, horizon: "restricted" } }, signal))
    .toMatchObject({ state: "blocked" });
  expect(await worker.read()).toMatchObject({ items: [], coverage: [{ gap: true, count: 38 }] });
  expect(await worker.syncGoogle(full, signal)).toMatchObject({ count: 38 });
});

mac("keeps an empty reset stale until a complete horizon and its history are proven", async () => {
  const { worker } = await setup();
  const input = batch();
  input.pages = [{ result: { state: "complete", items: [], through, checkpoint: token(40) } }];
  input.advice = [];
  expect(await worker.syncGoogle(input, signal)).toMatchObject({ state: "complete", count: 0 });
  await worker.syncGoogle({ ...mail, advice: [], pages: [
    { checkpoint: token(40), result: { state: "blocked", reason: "reset" } },
  ] }, signal);
  const inventory = input.inventory!;
  for (const candidate of [
    { ...mail, pages: input.pages, advice: [] },
    { ...input, inventory: { ...inventory, horizon: "restricted" as const } },
    { ...input, inventory: { ...inventory, start: token(41) } },
    { ...input, inventory: { ...inventory, history: delta(39, []).pages } },
  ]) {
    expect(await worker.syncGoogle(candidate, signal)).toMatchObject({ state: "blocked" });
    expect(await worker.read()).toMatchObject({ coverage: [{ count: 0, gap: true }] });
  }
  expect(await worker.syncGoogle(input, signal)).toMatchObject({ state: "complete", count: 0 });
});

mac("commits neither inventory nor concurrent arrivals when history catch-up is interrupted", async () => {
  const { worker, restart } = await setup();
  const input = batch();
  input.inventory!.history = [
    { checkpoint: token(40), result: { state: "more", items: [message(37)], nextPage: token(70) } },
    { checkpoint: token(40), page: token(70), delayMs: 900,
      result: { state: "complete", items: [message(38)], checkpoint: token(41), through } },
  ];
  input.advice.push({ id: "m38", revision: "1", note: "Check arrival" });
  const pending = worker.syncGoogle(input, signal);
  await new Promise(resolve => setTimeout(resolve, 200));
  process.kill(worker.pid, "SIGKILL");
  await worker.exited;
  expect(await pending).toMatchObject({ state: "blocked" });
  const next = await restart();
  expect(await next.read()).toMatchObject({ items: [], coverage: [{ gap: true, count: 0, through: null }] });
  delete input.inventory!.history[1]!.delayMs;
  expect(await next.syncGoogle(input, signal)).toMatchObject({ state: "complete", count: 39, checkpoint: token(41) });
  expect(await next.inbox()).toHaveLength(2);
});

mac("requires Calendar catch-up after switching back and preserves current mail", async () => {
  const { worker } = await setup();
  await worker.syncGoogle(batch(), signal);
  await worker.changeSource({ scope, epoch: 1, action: "primary" });
  const calendar = { scope, epoch: 2, resource: "primary", advice: [], pages: [
    { calendar: "primary", result: { state: "complete", items: [], through, checkpoint: token(50) } },
  ], inventory: { horizon: "full", start: token(50), history: [
    { calendar: "primary", checkpoint: token(50), result: { state: "complete", items: [], through, checkpoint: token(50) } },
  ] } } satisfies SyncInput;
  expect(await worker.syncGoogle(calendar, signal)).toMatchObject({ state: "complete" });
  await worker.changeSource({ scope, epoch: 2, action: "family" });
  await worker.changeSource({ scope, epoch: 3, action: "primary" });
  expect(await worker.read()).toMatchObject({ coverage: [
    { resource: "mailbox", gap: false }, { resource: "primary", gap: true },
  ] });
  expect(await worker.inbox()).toHaveLength(1);
  expect(await worker.syncGoogle({ scope, resource: "primary", advice: [], epoch: 4, pages: [{ ...delta(50, []).pages[0]!, calendar: "primary" }] }, signal)).toMatchObject({ state: "complete" });
  expect(await worker.health()).toMatchObject({ mode: "ready" });
});

mac("fences both delayed and queued mailbox batches when a pause is confirmed", async () => {
  const { worker } = await setup();
  const slow = batch();
  slow.pages[0]!.delayMs = 450;
  const first = worker.syncGoogle(slow, signal);
  await new Promise(resolve => setTimeout(resolve, 100));
  const second = worker.syncGoogle(batch(), signal);
  const pause = worker.changeSource({ scope, epoch: 1, action: "pause" });
  expect(await pause).toMatchObject({ state: "paused" });
  expect(await first).toMatchObject({ state: "blocked" });
  expect(await second).toMatchObject({ state: "blocked" });
  await worker.changeSource({ scope, epoch: 2, action: "resume" });
  expect(await worker.read()).toMatchObject({ items: [], coverage: [{ count: 0, gap: true }] });
});

mac("keeps a mailbox read current for a redundant grant or malformed pause", async () => {
  const { worker } = await setup();
  const slow = batch();
  slow.pages[0]!.delayMs = 400;
  const pending = worker.syncGoogle(slow, signal);
  await new Promise(resolve => setTimeout(resolve, 100));
  const duplicate = worker.changeSource({ scope, epoch: 1, action: "gmail" });
  const invalid = { scope, epoch: 1, action: "pause", extra: true } as const;
  const malformed = worker.changeSource(invalid);
  expect(await pending).toMatchObject({ state: "complete", count: 37 });
  expect(await duplicate).toBeNull();
  expect(await malformed).toBeNull();
});
