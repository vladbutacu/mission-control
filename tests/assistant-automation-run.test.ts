import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runWatch, watchHistory } from "../src/assistant/automation-run.ts";
import type { Observation, RunStore, Watch, WatchPort } from "../src/assistant/automation-watch.ts";

let root: string;
let store: RunStore;
let watch: Watch;
let source: Observation | undefined;
let now: number;
let active: boolean;
let port: WatchPort;
const clock = () => now;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "watch-"));
  store = { path: join(root, "private.db"), create: true, key: randomBytes(32) };
  now = Date.parse("2026-03-20T08:00:00Z");
  active = true;
  source = { revision: 1, waiting: true };
  watch = { owner: "owner", id: "rule", revision: 1, authority: "grant", target: "review", project: "project",
    generation: 1, workflowDigest: "digest", trigger: { kind: "change" }, nextRun: null, expiresAt: now + 60 * 86400000 };
  port = { current: async work => active ? work(watch) : undefined, observe: async () => source };
});
afterEach(() => rm(root, { recursive: true, force: true }));

const event = (revision = 1) => runWatch(store, port, { kind: "change", revision }, clock);
it("commits duplicate delivery once across reopen", async () => {
  expect(await event()).toBe("committed");
  store.create = false;
  expect(await event()).toBe("skipped");
});

const history = () => watchHistory(store, port, clock);
const tick = () => runWatch(store, port, { kind: "clock" }, clock);
it("rejects forged wakes, coalesces changes and withdraws a cleared review", async () => {
  expect(await tick()).toBe("skipped");
  expect(await event(999)).toBe("skipped");
  expect(await Promise.all([event(), event()]).then(values => values.sort())).toEqual(["committed", "skipped"]);
  source = { revision: 3, waiting: true };
  expect(await event(3)).toBe("committed");
  expect((await history())?.notices).toEqual([{ target: "review", revision: 3 }]);
  source = undefined;
  expect(await event(4)).toBe("skipped");
  port.observe = async () => { throw Error("offline"); };
  expect(await event(4)).toBe("skipped");
  expect((await history())?.notices).toHaveLength(1);
  port.observe = async () => source;
  source = { revision: 4, waiting: false };
  expect(await event(4)).toBe("committed");
  source = { revision: 2, waiting: true };
  expect(await event(2)).toBe("skipped");
  expect((await history())?.notices).toEqual([]);
  expect((await history())?.receipts).toHaveLength(3);
});

it("coalesces ten missed mornings and retains the local hour across spring DST", async () => {
  watch.trigger = { kind: "local", zone: "Europe/Amsterdam", days: "daily", time: "09:00" };
  watch.nextRun = now;
  now--;
  expect(await tick()).toBe("skipped");
  expect(await event()).toBe("skipped");
  now = Date.parse("2026-03-29T07:30:00Z");
  expect(await tick()).toBe("committed");
  store.create = false;
  expect(await tick()).toBe("skipped");
  const next = Date.parse("2026-03-30T07:00:00Z");
  expect(await history()).toEqual({ nextRun: next, notices: [{ target: "review", revision: 1 }],
    receipts: [{ occurrence: "clock:" + Date.parse("2026-03-29T07:00:00Z"), revision: 1, epoch: 1, outcome: "waiting" }] });
  now = next;
  expect(await tick()).toBe("committed");
  expect((await history())?.notices).toHaveLength(1);
});

function interval() {
  watch.trigger = { kind: "interval", intervalMs: 300000 };
  watch.nextRun = now;
}

async function suspendTick() {
  interval();
  let resume!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const original = port.observe;
  port.observe = async () => {
    const snapshot = structuredClone(source);
    port.observe = original;
    entered();
    await gate;
    return snapshot;
  };
  const result = tick();
  await ready;
  return async () => { resume(); return result; };
}

it("reclaims a lost worker after reopen and rejects its delayed result", async () => {
  const resume = await suspendTick();
  store.create = false;
  expect(await tick()).toBe("skipped");
  now += 30000;
  expect(await tick()).toBe("committed");
  expect(await resume()).toBe("skipped");
  expect((await history())?.receipts.map(row => row.epoch)).toEqual([2]);
});

it("rejects a delayed observation even without a competing publisher", async () => {
  const resume = await suspendTick();
  source = { revision: 2, waiting: false };
  expect(await resume()).toBe("skipped");
  expect(await history()).toEqual({ nextRun: now, receipts: [], notices: [] });
  now += 30000;
  expect(await tick()).toBe("committed");
  expect((await history())?.receipts[0]).toMatchObject({ epoch: 2, outcome: "clear", revision: 2 });
});

it("suppresses a revoked watch and recovers the same pending instant under a fresh revision", async () => {
  const resume = await suspendTick();
  active = false;
  expect(await resume()).toBe("skipped");
  expect(await history()).toBeUndefined();
  active = true;
  watch.revision++;
  watch.authority = "replacement";
  now += 30000;
  expect(await tick()).toBe("committed");
  const original = structuredClone(watch);
  for (const change of [{ owner: "other" }, { target: "other" }, { generation: 2 }, { authority: "old" }]) {
    watch = { ...original, ...change };
    expect((await history())?.receipts).toEqual([]);
  }
  watch = original;
  expect((await history())?.receipts).toHaveLength(1);
});

it("fences an in-place rule edit while a worker is suspended", async () => {
  const resume = await suspendTick();
  watch.revision++;
  expect(await resume()).toBe("skipped");
  expect((await history())?.receipts).toEqual([]);
});

it("reads expiry after final source validation", async () => {
  const resume = await suspendTick();
  watch.expiresAt = now + 1000;
  expect(await resume()).toBe("skipped");
  now += 30000;
  watch.expiresAt = now + 1000;
  let count = 0;
  port.observe = async () => {
    if (++count === 2) now = watch.expiresAt;
    return source;
  };
  expect(await tick()).toBe("skipped");
  expect(await history()).toBeUndefined();
  now--;
  expect((await history())?.receipts).toEqual([]);
});

it("refuses an expired lease even when no successor has claimed it", async () => {
  const resume = await suspendTick();
  now += 30000;
  expect(await resume()).toBe("skipped");
  expect((await history())?.receipts).toEqual([]);
});

it("uses the earlier repeated local hour once and advances to winter time", async () => {
  now = Date.parse("2026-10-25T00:30:00Z");
  watch.expiresAt = now + 864000000;
  watch.trigger = { kind: "local", zone: "Europe/Amsterdam", days: "daily", time: "02:30" };
  watch.nextRun = now;
  expect(await tick()).toBe("committed");
  now += 3600000;
  expect(await tick()).toBe("skipped");
  expect((await history())?.nextRun).toBe(Date.parse("2026-10-26T01:30:00Z"));
});

it("prevents a delayed change from resurrecting an already cleared notice", async () => {
  let resume!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  port.observe = async () => {
    const snapshot = structuredClone(source);
    if (++calls === 2) {
      entered();
      await gate;
    }
    return snapshot;
  };
  const old = event();
  await ready;
  source = { revision: 2, waiting: false };
  expect(await event(2)).toBe("committed");
  resume();
  expect(await old).toBe("skipped");
  expect(await history()).toEqual({ nextRun: null, notices: [],
    receipts: [{ occurrence: "change:2", epoch: 1, revision: 2, outcome: "clear" }] });
});

it("keeps a committed occurrence unique across a replacement grant", async () => {
  interval();
  expect(await tick()).toBe("committed");
  watch.revision++;
  watch.authority = "replacement";
  expect(await tick()).toBe("skipped");
  now += 300000;
  expect(await tick()).toBe("committed");
  expect((await history())?.receipts).toHaveLength(1);
});

it("fails closed when the private store is missing or locked on restore", async () => {
  store.create = false;
  await expect(event()).rejects.toMatchObject({ code: "ENOENT" });
  store.create = true;
  expect(await event()).toBe("committed");
  store.create = false;
  const key = store.key;
  store.key = randomBytes(32);
  await expect(history()).rejects.toThrow();
  store.key = key;
  expect((await history())?.receipts).toHaveLength(1);
});
