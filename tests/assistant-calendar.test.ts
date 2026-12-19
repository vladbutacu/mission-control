import { expect, it, onTestFinished } from "vitest";
import { fixture, scope } from "./helpers/assistant-memory-storage.ts";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import type { Observation, Page, SyncInput } from "../src/assistant/service/google-batch.ts";

const mac = it.runIf(process.platform === "darwin");
const signal = new AbortController().signal;
const through = "2026-12-10T12:00:00.000Z";
const token = (n: number) => n.toString(16).padStart(64, "0");
const calendar = "primary";
const base = { scope, epoch: 1, resource: calendar, advice: [] } as const;
function event(i: number, version = 1) {
  const hour = (offset: number) => new Date(Date.UTC(2026, 9, 25 + i, offset)).toISOString();
  return { kind: "occurrence", change: "upsert", id: "e" + i, revision: String(version),
    observed: new Date(Date.UTC(2026, 9, version)).toISOString(),
    payload: { title: "Visit " + i, series: "daily", original: hour(0), start: hour(version - 1),
      end: hour(version), timeZone: "Europe/Amsterdam", allDay: false } } as const;
}
function delta(n: number, items: Observation[]): SyncInput {
  return { ...base, advice: [], pages: [{ calendar, checkpoint: token(n),
    result: { state: "complete", checkpoint: token(n+1), through, items } }] };
}
function full(items: Observation[], history: Observation[] = []): SyncInput {
  const pages: Page[] = [
    { calendar, result: { state: "more", nextPage: token(99), items: items.slice(0,25) } },
    { calendar, page: token(99), result: { state: "complete", through, checkpoint: token(1), items: items.slice(25) } },
  ];
  return { ...base, advice: [], pages, inventory: { horizon: "full", start: token(1), history: delta(1, history).pages } };
}
async function setup() {
  const { options } = await fixture();
  async function launch(create: boolean) {
    const worker = await startAdvisoryService({ ...options, create, syntheticGoogle: true });
    onTestFinished(() => worker.stop());
    return worker;
  }
  const worker = await launch(true);
  await worker.changeSource({ scope, epoch: 0, action: calendar });
  return { worker, restart: () => launch(false) };
}
const events = Array.from({ length: 31 }, (_, i) => event(i));
const reset = (n: number): SyncInput => ({ ...base, advice: [], pages: [
  { calendar, checkpoint: token(n), result: { state: "blocked", reason: "reset" } },
] });

mac("recovers 31 instances and a move without exposing an interrupted rebuild", async () => {
  const { worker, restart } = await setup();
  const first = await worker.syncGoogle(full(events), signal);
  const moved = await worker.syncGoogle(delta(2, [event(0,2)]), signal);
  const invalid = await worker.syncGoogle(reset(3), signal);
  const broken = full(events);
  broken.pages.pop();
  const failed = await worker.syncGoogle(broken, signal);
  const stale = await worker.read();
  console.info({ first, moved, invalid, failed, coverage: stale.coverage });
  expect(first).toMatchObject({ state: "complete", count: 31, checkpoint: token(2) });
  expect(moved).toMatchObject({ count: 31, checkpoint: token(3) });
  expect(invalid).toMatchObject({ reason: "reset" });
  expect(failed.state).toBe("blocked");
  expect(stale).toMatchObject({ agenda: [], coverage: [{ count: 31, gap: true, through }] });
  await worker.stop();
  const next = await restart();
  expect(await next.syncGoogle(delta(3, []), signal)).toMatchObject({ state: "blocked" });
  const rebuilt = full(events, [event(0,2), event(31)]);
  expect(await next.syncGoogle(rebuilt, signal)).toMatchObject({ count: 32 });
  const { agenda } = await next.read();
  expect(agenda?.map(row => row.start)).toEqual([event(0,2), ...events.slice(1), event(31)].map(e => e.payload.start));
  expect(new Set(agenda?.map(row => row.reference)).size).toBe(32);
});

mac("preserves date bounds and recurrence identity through cancellation and unordered replay", async () => {
  const { worker } = await setup();
  const day = { ...event(2), payload: { ...event(2).payload, allDay: true,
    start: "2026-03-29", end: "2026-03-30", original: "2026-03-29", series: "annual" } };
  const initial = full([day, event(0), event(1)]);
  initial.advice.push({ id: "e0", revision: "1", note: "Check overlap" });
  expect(await worker.syncGoogle(initial, signal)).toMatchObject({ count: 3 });
  const { agenda, items } = await worker.read();
  expect(agenda).toMatchObject([{ start: "2026-03-29", end: "2026-03-30", allDay: true },
    { start: "2026-10-25T00:00:00.000Z" }, { title: "Visit 1" }]);
  expect(items[0]!.provenance?.series).toBe(agenda![1]!.series);
  expect(agenda![1]!.series).toMatch(/^[a-f0-9]{64}$/);
  expect(agenda![1]!.series).toBe(agenda![2]!.series);
  const moved = { ...day, revision: "2", observed: through,
    payload: { ...day.payload, start: "2026-03-30", end: "2026-04-01" } };
  const deleted = { ...event(0,3), change: "delete", payload: null } as const;
  const changes = delta(2, [deleted, moved, event(0,2), deleted, day]);
  expect(await worker.syncGoogle(changes, signal)).toMatchObject({ count: 2 });
  expect(await worker.syncGoogle(changes, signal)).toMatchObject({ count: 2 });
  expect(await worker.syncGoogle(delta(3, [event(0)]), signal)).toMatchObject({ count: 2 });
  expect(await worker.inbox()).toEqual([]);
  expect((await worker.read()).agenda).toEqual([{ ...agenda![0], start: "2026-03-30", end: "2026-04-01" }, agenda![2]]);
  expect(await worker.syncGoogle(delta(4, [{ ...event(0,4), id: "alias" }]), signal)).toMatchObject({ reason: "invalid" });
});

mac("rejects incomplete inventories, calendar substitutions and malformed identities", async () => {
  const { worker } = await setup();
  expect(await worker.read()).toMatchObject({ agenda: [], coverage: [{ gap: true }] });
  const single = { ...event(0), payload: { title: "One", allDay: false, timeZone: "Europe/Amsterdam",
    start: event(0).payload.start, end: event(0).payload.end } } as const;
  for (const payload of [{ ...single.payload, title: "\n" }, { ...single.payload, start: single.payload.end },
    { ...single.payload, allDay: true, start: "2026-02-29", end: "2026-03-01" },
    { ...single.payload, series: "daily" }, { ...single.payload, original: single.payload.start }]) {
    expect(await worker.syncGoogle(full([{ ...single, payload }]), signal)).toMatchObject({ reason: "invalid" });
  }
  expect(await worker.syncGoogle(full([single, event(1)]), signal)).toMatchObject({ count: 2 });
  const wrong = delta(2, []);
  wrong.pages[0]!.calendar = "family";
  expect(await worker.syncGoogle(wrong, signal)).toMatchObject({ reason: "invalid" });
  expect(await worker.syncGoogle(delta(2, [event(0,2)]), signal)).toMatchObject({ reason: "invalid" });
  expect(await worker.syncGoogle(reset(2), signal)).toMatchObject({ reason: "reset" });
  const restricted = full([single,event(1)]);
  restricted.inventory!.horizon = "restricted";
  for (const gap of [restricted, full([single]), full([])]) {
    expect(await worker.syncGoogle(gap, signal)).toMatchObject({ reason: "invalid" });
    expect(await worker.read()).toMatchObject({ agenda: [], coverage: [{ gap: true, count: 2 }] });
  }
  expect(await worker.syncGoogle(full([single,event(1)]), signal)).toMatchObject({ count: 2 });
});

for (const action of ["pause", "family"] as const) {
  mac("blocks a pending calendar read on " + action, async () => {
    const { worker } = await setup();
    expect(await worker.syncGoogle(full(events), signal)).toMatchObject({ count: 31 });
    const slow = delta(2, [event(0,2)]);
    slow.pages[0]!.delayMs = 700;
    const pending = worker.syncGoogle(slow, signal);
    await new Promise(resolve => setTimeout(resolve, 120));
    await worker.changeSource({ scope, epoch: 1, action });
    expect(await pending).toMatchObject({ state: "blocked" });
    expect((await worker.read()).agenda ?? []).toEqual([]);
    await worker.changeSource({ scope, epoch: 2, action: action === "pause" ? "resume" : "primary" });
    expect(await worker.read()).toMatchObject({ coverage: [{ count: 31, gap: true }] });
    expect(await worker.syncGoogle({ ...delta(2, []), epoch: 3 }, signal)).toMatchObject({ count: 31 });
    expect((await worker.read()).agenda![0]!.start).toBe(event(0).payload.start);
  });
}

mac("shows the calendar title and fences old advice after a gap, cancellation and reinstatement", async () => {
  const { worker } = await setup();
  const advice = { id: "e0", revision: "1", note: "Check overlap" };
  await worker.syncGoogle({ ...full(events), advice: [advice] }, signal);
  const first = (await worker.read()).items[0]!;
  expect(first.text).toBe("Visit 0");
  expect(first.provenance).not.toHaveProperty("original");
  const invalid = delta(2, []);
  invalid.pages[0]!.calendar = "family";
  expect(await worker.syncGoogle(invalid, signal)).toMatchObject({ state: "blocked" });
  expect(await worker.inbox()).toEqual([]);
  await worker.syncGoogle({ ...delta(2, [event(0)]), advice: [{ ...advice, note: "Check location" }] }, signal);
  const changed = (await worker.read()).items[0]!;
  expect(changed).toMatchObject({ id: first.id, revision: first.revision + 1 });
  await worker.syncGoogle(delta(3, [{ ...event(0,2), change: "delete", payload: null }]), signal);
  expect(await worker.inbox()).toEqual([]);
  await worker.syncGoogle({ ...delta(4, [event(0,3)]), advice: [{ ...advice, revision: "3" }] }, signal);
  const restored = (await worker.read()).items[0]!;
  expect(restored.provenance?.original).toBe(event(0).payload.start);
  expect(restored).toMatchObject({ id: first.id, revision: changed.revision + 2,
    provenance: { reference: first.provenance!.reference, series: first.provenance!.series } });
});

mac("keeps a calendar read current when queued pause approval expires or belongs to another lease", async () => {
  const { worker } = await setup();
  const slow = full(events);
  slow.pages[0]!.delayMs = 450;
  const first = worker.syncGoogle(slow, signal);
  await new Promise(resolve => setTimeout(resolve, 100));
  const pause = { scope, epoch: 1, action: "pause" } as const;
  const stale = worker.changeSource({ ...pause, epoch: 0 });
  const unrelated = worker.changeSource({ ...pause, scope: { ...scope, generation: 2 } });
  let fresh = true;
  const pending = worker.changeSource(pause, () => fresh).catch(() => "expired");
  fresh = false;
  expect(await first).toMatchObject({ state: "complete", count: 31 });
  expect(await stale).toBeNull();
  expect(await unrelated).toBeNull();
  expect(await pending).toBe("expired");
  expect(await worker.read()).toMatchObject({ coverage: [{ count: 31, gap: false }] });
});

mac("keeps the newest cancellation observation across restart without incrementing the revision twice", async () => {
  const { worker, restart } = await setup();
  const advice = { id: "e0", revision: "1", note: "Check overlap" };
  await worker.syncGoogle({ ...full(events), advice: [advice] }, signal);
  const original = (await worker.read()).items[0]!;
  const deletion = { ...event(0,2), change: "delete", payload: null } as const;
  expect(await worker.syncGoogle(delta(2, [deletion]), signal)).toMatchObject({ count: 30 });
  expect(await worker.syncGoogle(delta(3, [{ ...deletion, observed: event(0,4).observed }]), signal)).toMatchObject({ count: 30 });
  await worker.stop();
  const next = await restart();
  expect(await next.syncGoogle(delta(4, [event(0,3)]), signal)).toMatchObject({ count: 30 });
  expect((await next.read()).agenda?.map(e => e.title)).not.toContain("Visit 0");
  expect(await next.syncGoogle({ ...delta(5, [event(0,5)]), advice: [{ ...advice, revision: "5" }] }, signal))
    .toMatchObject({ count: 31 });
  expect((await next.read()).items[0]!.revision).toBe(original.revision + 2);
});

mac("remembers a cancelled instance learned from an older upsert across restart", async () => {
  const { worker, restart } = await setup();
  await worker.syncGoogle(full(events.slice(1)), signal);
  const deletion = { ...event(0,2), change: "delete", payload: null } as const;
  expect(await worker.syncGoogle(delta(2, [deletion]), signal)).toMatchObject({ count: 30 });
  expect(await worker.syncGoogle(delta(3, [event(0)]), signal)).toMatchObject({ count: 30 });
  await worker.stop();
  const next = await restart();
  expect(await next.syncGoogle(delta(4, [{ ...event(0,3), id: "alias" }]), signal)).toMatchObject({ reason: "invalid" });
  expect(await next.read()).toMatchObject({ agenda: [], coverage: [{ count: 30, gap: true }] });
  expect(await next.syncGoogle(delta(4, []), signal)).toMatchObject({ count: 30 });
});
