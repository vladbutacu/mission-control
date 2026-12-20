import { claimSchema } from "../src/core/storage/claims.ts";
import { withTransaction, type Transaction } from "../src/core/storage/transactions.ts";
import { authorization } from "../src/assistant/automation-ledger.ts";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as runner from "../src/assistant/automation-run.ts";
import * as domain from "../src/assistant/automation-watch.ts";
import type { RunStore, Watch, WatchPort } from "../src/assistant/automation-watch.ts";

let root: string;
let store: RunStore;
let now: number;
const clock = () => now;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "limits-"));
  store = { path: join(root, "runs.db"), key: randomBytes(32), create: true };
  now = 1_000_000;
});
afterEach(() => rm(root, { recursive: true, force: true }));

function fixture(id = "a", changes: Partial<Watch> = {}) {
  const watch: Watch = { id, owner: "owner", project: "enrolled", generation: 1, workflowDigest: "workflow",
    target: "review", revision: 1, authority: "grant-" + id, expiresAt: now + 86400000,
    nextRun: null, trigger: { kind: "change" }, ...changes };
  const observe = vi.fn<WatchPort["observe"]>(async () => ({ revision: 1, waiting: true }));
  const port: WatchPort = { current: async work => work(watch), observe };
  return { watch, port, observe,
    run: (revision = 1, extra = {}) => runner.runWatch(store, port, { kind: "change", revision, ...extra }, clock),
    tick: () => runner.runWatch(store, port, { kind: "clock" }, clock),
    status: () => runner.watchLimits(store, port, clock),
    history: () => runner.watchHistory(store, port, clock) };
}

it("coalesces concurrent equivalent notifications after reopen and clears both", async () => {
  const a = fixture(), b = fixture("b");
  expect(await Promise.all([a.run(), b.run()])).toEqual(["committed", "committed"]);
  store.create = false;
  const histories = await Promise.all([a.history(), b.history()]);
  expect(histories.flatMap(h => h?.notices)).toEqual([{ target: "review", revision: 1 }]);
  expect(histories.flatMap(h => h?.receipts)).toHaveLength(2);
  expect((await a.status())!.coalesced + (await b.status())!.coalesced).toBe(1);
  b.observe.mockResolvedValue({ revision: 2, waiting: false });
  expect(await b.run(2)).toBe("committed");
  expect((await a.history())?.notices).toEqual([]);
  expect(await fixture("c").run()).toBe("skipped");
});

it.each([{ target: "other" }, { generation: 2 }, { project: "other" }, { workflowDigest: "other" }, { owner: "other" }])(
  "preserves different obligations %j", async changes => {
    const a = fixture(), b = fixture("b", changes);
    await a.run();
    await b.run();
    expect((await a.history())?.notices).toHaveLength(1);
    expect((await b.history())?.notices).toHaveLength(1);
  });

it("rejects cycles, amplification and excessive polling before reading", async () => {
  const a = fixture(), b = fixture("b"), c = fixture("c", { nextRun: now, trigger: { kind: "interval", intervalMs: 1000 } });
  await a.run(1, { chain: ["a", "b"] });
  await b.run(1, { fanout: 5 });
  await c.tick();
  for (const item of [a, b, c]) expect(item.observe).not.toHaveBeenCalled();
  expect((await a.status())?.pause).toBe("cycle");
  expect((await b.status())?.pause).toBe("fanout");
  expect((await c.status())?.pause).toBe("frequency");
});

it("bounds a storm of unique forged revisions without blocking another rule", async () => {
  const a = fixture();
  for (let revision = 2; revision <= 25; revision++) await a.run(revision);
  expect(a.observe).toHaveBeenCalledTimes(12);
  store.create = false;
  expect(await a.status()).toMatchObject({ pause: "quota", attempts: 12, failures: 0 });
  expect(await fixture("b").run()).toBe("committed");
});

it("suspends permanent denial and pauses three failed reads with fenced recovery", async () => {
  const a = fixture();
  a.observe.mockRejectedValue(Error("offline"));
  for (let i = 1; i <= 5; i++) await a.run(i);
  expect(a.observe).toHaveBeenCalledTimes(3);
  const state = (await a.status())!;
  expect(state).toMatchObject({ pause: "transient", failures: 3 });
  const recover = () => runner.recoverWatch(store, a.port, state, clock);
  expect(await runner.recoverWatch(store, a.port, { ...state, pause: "quota" }, clock)).toBe(false);
  a.watch.authority = "replacement";
  expect(await recover()).toBe(false);
  a.watch.authority = state.authority;
  a.watch.revision++;
  expect(await recover()).toBe(false);
  a.watch.revision--;
  expect(await recover()).toBe(true);
  expect(await recover()).toBe(false);
  a.observe.mockRejectedValue(new domain.WatchDenied());
  await a.run();
  expect(await a.status()).toMatchObject({ pause: "denied", recoveries: 1, lastRecovery: "transient" });
  expect(await recover()).toBe(false);
});

it("limits claims to two attempts for a scheduled occurrence", async () => {
  const a = fixture("a", { trigger: { kind: "interval", intervalMs: 300000 }, nextRun: now });
  a.observe.mockRejectedValue(Error("offline"));
  for (let i = 0; i < 3; i++) {
    await a.tick();
    now += 30000;
  }
  expect(a.observe).toHaveBeenCalledTimes(2);
  expect(await a.status()).toMatchObject({ pause: "attempts", attempts: 2 });
});

it("upgrades old receipts, rejects old readers and restores a closed snapshot", async () => {
  const a = fixture(), b = fixture("b");
  async function previous(tx: Transaction) {
    await tx.run(`CREATE TABLE private_runs (scope TEXT NOT NULL, authorization TEXT NOT NULL,
      occurrence TEXT NOT NULL, epoch INTEGER NOT NULL, revision INTEGER NOT NULL, outcome TEXT NOT NULL,
      nextRun INTEGER, PRIMARY KEY (scope, occurrence))`);
    for (const { watch } of [a, b]) {
      await tx.run("INSERT INTO private_runs VALUES (?, ?, 'change:1', 1, 1, 'waiting', NULL)",
        [JSON.stringify([watch.owner, watch.id, watch.project, watch.target]), authorization(watch)]);
    }
  }
  const old = () => withTransaction({ ...store, migrations: [claimSchema, previous] }, tx => tx.all("SELECT * FROM private_runs"));
  expect(await old()).toHaveLength(2);
  store.create = false;
  expect((await a.history())?.notices).toHaveLength(1);
  expect((await b.history())?.notices).toHaveLength(0);
  await expect(old()).rejects.toThrow("Unsupported transaction schema");
  const restored = join(root, "restored.db");
  await copyFile(store.path, restored);
  store.path = restored;
  for (const item of [a, b]) expect((await item.history())?.receipts).toEqual([
    { occurrence: "change:1", epoch: 1, revision: 1, outcome: "waiting" },
  ]);
  expect((await b.history())?.notices).toHaveLength(0);
});

it("bounds a stalled final read without blocking an independent watch", async () => {
  const a = fixture("a", { trigger: { kind: "interval", intervalMs: 300000 }, nextRun: now });
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(new AbortController().signal)
    .mockReturnValueOnce(deadline.signal);
  try {
    a.observe.mockResolvedValueOnce({ revision: 1, waiting: true }).mockImplementationOnce(async () => {
      entered();
      return new Promise(() => {});
    });
    const slow = a.tick();
    await ready;
    expect(timeout).toHaveBeenLastCalledWith(5000);
    expect(await fixture("healthy").run()).toBe("committed");
    deadline.abort();
    expect(await slow).toBe("skipped");
    expect(await a.status()).toMatchObject({ failures: 1, concurrent: 0 });
  } finally {
    timeout.mockRestore();
  }
});

it("bounds concurrent reads on a single rule even without declared fanout", async () => {
  const a = fixture();
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  a.observe.mockImplementation(async () => {
    if (a.observe.mock.calls.length === 4) entered();
    await gate;
    throw new domain.WatchDenied();
  });
  const storm = Promise.all([1, 2, 3, 4].map(revision => a.run(revision)));
  await ready;
  expect(await a.run(5)).toBe("skipped");
  expect(await a.status()).toMatchObject({ pause: "fanout", attempts: 4, concurrent: 4 });
  release();
  await storm;
  expect(await a.status()).toMatchObject({ pause: "denied", attempts: 4, concurrent: 0 });
});

it("skips a previously delivered occurrence without source reads or quota exhaustion", async () => {
  const a = fixture();
  expect(await a.run()).toBe("committed");
  a.observe.mockClear();
  for (let i = 0; i < 13; i++) expect(await a.run()).toBe("skipped");
  expect(a.observe).not.toHaveBeenCalled();
  expect(await a.status()).toMatchObject({ pause: null, attempts: 1 });
});

it("reports only admitted attempts and requires fresh quota before recovery", async () => {
  const a = fixture();
  for (let revision = 2; revision <= 14; revision++) await a.run(revision);
  const state = (await a.status())!;
  expect(await runner.recoverWatch(store, a.port, state, clock)).toBe(false);
  now += 60_000;
  expect(await runner.recoverWatch(store, a.port, state, clock)).toBe(true);
  expect(await a.run()).toBe("committed");
  expect(await a.status()).toMatchObject({ pause: null, used: 1, attempts: 13, recoveries: 1 });
});

it("retains a late permanent denial across competing operator recovery", async () => {
  const a = fixture();
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  a.observe.mockImplementationOnce(async () => {
    entered();
    await held;
    throw new domain.WatchDenied();
  });
  const pending = a.run();
  await ready;
  await a.run(2, { chain: ["a"] });
  const paused = (await a.status())!;
  expect(paused).toMatchObject({ pause: "cycle", concurrent: 1 });
  const resumed = await runner.recoverWatch(store, a.port, paused, clock);
  release();
  await pending;
  const denied = (await a.status())!;
  expect(denied).toMatchObject({ pause: "denied", concurrent: 0 });
  expect(resumed).toBe(false);
  expect(await runner.recoverWatch(store, a.port, paused, clock)).toBe(false);
  expect(await runner.recoverWatch(store, a.port, denied, clock)).toBe(true);
});

it.each([{ generation: 2 }, { target: "other" }, { id: "other" }])(
  "binds recovery to full authorization across changes to %j", async changes => {
    const a = fixture();
    await a.run(2, { chain: ["a"] });
    const old = (await a.status())!;
    Object.assign(a.watch, changes);
    await a.run(2, { chain: [a.watch.id] });
    const fresh = (await a.status())!;
    expect(await runner.recoverWatch(store, a.port, old, clock)).toBe(false);
    expect(await runner.recoverWatch(store, a.port, fresh, clock)).toBe(true);
  });

it.each([0, -1, 299999, 300000.5, Infinity, NaN])(
  "pauses invalid interval %s before scheduling", async intervalMs => {
    const a = fixture("a", { trigger: { kind: "interval", intervalMs }, nextRun: now + 1 });
    expect(await a.tick()).toBe("skipped");
    expect(await a.status()).toMatchObject({ pause: "frequency", attempts: 0, used: 0 });
    expect(a.observe).not.toHaveBeenCalled();
  });

it("leaves a valid future interval uncharged", async () => {
  const a = fixture("a", { trigger: { kind: "interval", intervalMs: 300000 }, nextRun: now + 1 });
  expect(await a.tick()).toBe("skipped");
  expect(await a.status()).toMatchObject({ pause: null, attempts: 0, used: 0 });
});
