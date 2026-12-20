import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withTransaction, type Transaction } from "../src/core/storage/transactions.ts";
import {
  acquireClaim, claimSchema, claimStatus, engineeringBusy, enqueueClaim, markDispatched, readClaimLease,
  reconcileClaim, settleClaim, type ClaimKey, type Lease,
} from "../src/core/storage/claims.ts";

const key: ClaimKey = { domain: "engineering", owner: "fixture", lineage: "job", occurrence: "run", effect: "local" };
const manual = { ...key, occurrence: "manual" };
const baseSchema = async (tx: Transaction) => { await tx.run("CREATE TABLE fixture (id INTEGER PRIMARY KEY)"); };
let root: string;
let store: Parameters<typeof withTransaction>[0];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mc-claims-"));
  store = { path: join(root, "store.db"), key: randomBytes(32), create: true, migrations: [baseSchema, claimSchema] };
  await withTransaction(store, tx => enqueueClaim(tx, key, 0));
  store.create = false;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("fences an old generation even when its completion carries the new expiry", async () => {
  await withTransaction(store, async tx => {
    const old = (await acquireClaim(tx, key, 0, 10))!;
    expect(await acquireClaim(tx, key, 9, 10)).toBeUndefined();
    const current = (await acquireClaim(tx, key, 10, 10))!;
    expect(current.generation).toBe(old.generation + 1);
    expect(await markDispatched(tx, current, 11)).toBe(true);
    expect(await settleClaim(tx, { ...old, expiresAt: current.expiresAt }, 12, "committed")).toBe(false);
    expect(await settleClaim(tx, current, 12, "committed")).toBe(true);
  });
});

it("blocks a lineage through dispatch expiry and restart until explicit reconciliation", async () => {
  const busy = (now: number) => withTransaction(store, tx => engineeringBusy(tx, key.owner, key.lineage, key.effect, now));
  await withTransaction(store, async tx => {
    await enqueueClaim(tx, manual, 0);
    expect(await acquireClaim(tx, key, 0, 10)).toBeDefined();
    expect(await acquireClaim(tx, manual, 5, 10)).toBeUndefined();
  });
  expect(await busy(9)).toBe(true);
  expect(await busy(10)).toBe(false);
  const lease = await withTransaction(store, async tx => {
    const current = (await acquireClaim(tx, key, 10, 10))!;
    expect(await markDispatched(tx, current, 11)).toBe(true);
    expect(await markDispatched(tx, current, 12)).toBe(false);
    return current;
  });
  expect(await busy(20)).toBe(true);
  await expect(withTransaction({ ...store, migrations: [baseSchema] }, async () => {
    throw Error("unsafe callback reached");
  })).rejects.toThrow(/version|migration|schema/i);
  await withTransaction(store, async tx => {
    expect(await readClaimLease(tx, key)).toEqual(lease);
    expect(await claimStatus(tx, key, 20)).toBe("uncertain");
    expect(await settleClaim(tx, lease, 20, "committed")).toBe(false);
    expect(await acquireClaim(tx, manual, 20, 10)).toBeUndefined();
    expect(await acquireClaim(tx, key, 20, 10)).toBeUndefined();
    expect(await reconcileClaim(tx, lease, 21, "committed")).toBe(true);
    await enqueueClaim(tx, key, 22);
    expect(await acquireClaim(tx, key, 22, 10)).toBeUndefined();
    expect(await acquireClaim(tx, manual, 22, 10)).toBeDefined();
  });
});

it("requires a fresh decision for each unknown outcome", async () => {
  await withTransaction(store, async tx => {
    const attempt = async (now: number) => {
      const lease = (await acquireClaim(tx, key, now, 10))!;
      expect(await settleClaim(tx, lease, now, "committed")).toBe(false);
      expect(await markDispatched(tx, lease, now)).toBe(true);
      expect(await settleClaim(tx, lease, now, "uncertain")).toBe(true);
      return lease;
    };
    const first = await attempt(0);
    expect(await acquireClaim(tx, key, 1, 10)).toBeUndefined();
    expect(await reconcileClaim(tx, first, 2, "retry")).toBe(true);
    const second = await attempt(3);
    expect(await reconcileClaim(tx, first, 4, "retry")).toBe(false);
    expect(await reconcileClaim(tx, second, 4, "committed")).toBe(true);
  });
});

it("keeps local occurrences, owners and targets independent", async () => {
  await withTransaction(store, async tx => {
    expect(await acquireClaim(tx, key, 0, 10)).toBeDefined();
    for (const other of [{ ...key, owner: "other" }, { ...key, effect: "other" }, { ...key, lineage: "other" },
      { ...key, domain: "private" as const }, { ...manual, domain: "private" as const }]) {
      await enqueueClaim(tx, other, 0);
      expect(await acquireClaim(tx, other, 0, 10)).toBeDefined();
    }
    const local = (await readClaimLease(tx, { ...key, domain: "private" }))!;
    expect(await settleClaim(tx, local, 1, "committed")).toBe(true);
    expect(await settleClaim(tx, local, 1, "committed")).toBe(false);
  });
});

async function receive(child: ChildProcess) {
  const abort = new AbortController();
  const options = { signal: abort.signal };
  try {
    return await Promise.race([
      once(child, "message", options).then(([message]) => message),
      once(child, "exit", options).then(([code]) => { throw Error("Unexpected worker exit " + code); }),
    ]);
  } finally {
    abort.abort();
  }
}

it("reclaims after a competing worker dies before dispatch and rejects its late completion", async () => {
  const start = () => fork(new URL("./helpers/claim-worker.ts", import.meta.url), [], {
    execArgv: ["--import", "tsx"], env: { HOME: root, TMPDIR: root },
  });
  const attempt = (child: ChildProcess, now: number): Promise<Lease | null> => {
    const reply = receive(child);
    child.send({ path: store.path, syntheticKey: store.key.toString("hex"), key, now });
    return reply;
  };
  const children = [start(), start()];
  try {
    expect(await Promise.all(children.map(receive))).toEqual(["ready", "ready"]);
    const results = await Promise.all(children.map(child => attempt(child, 0)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results.findIndex(Boolean);
    const old = results[winner]!;
    const claimant = children[winner]!;
    const survivor = children[1 - winner]!;
    const exit = once(claimant, "exit");
    expect(claimant.kill("SIGKILL")).toBe(true);
    expect(await exit).toEqual([null, "SIGKILL"]);
    expect(await attempt(survivor, 9)).toBeNull();
    const current = (await attempt(survivor, 10))!;
    expect(current.generation).toBe(old.generation + 1);
    await withTransaction(store, async tx => {
      expect(await markDispatched(tx, old, 11)).toBe(false);
      expect(await markDispatched(tx, current, 11)).toBe(true);
      expect(await settleClaim(tx, old, 12, "committed")).toBe(false);
      expect(await settleClaim(tx, current, 12, "committed")).toBe(true);
      expect(await settleClaim(tx, current, 12, "committed")).toBe(false);
    });
    expect(await attempt(survivor, 30)).toBeNull();
  } finally {
    await Promise.all(children.map(async child => {
      if (!child.connected) return;
      const exit = once(child, "exit");
      child.disconnect();
      await exit;
    }));
  }
});
