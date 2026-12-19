import { join } from "node:path";
import { expect, it } from "vitest";
import { registerGoogle } from "../src/assistant/service/google-store.ts";
import { registerBatches, upgradeCalendar } from "../src/assistant/service/google-sync.ts";
import { initializeOrigins } from "../src/assistant/service/memory/origins.ts";
import { withTransaction, type Transaction } from "../src/core/storage/transactions.ts";
import { fixture } from "./helpers/assistant-memory-storage.ts";

const mailbox = "gmail:v1:mailbox:no-spam-trash";
const primary = "calendar:v2:single:deleted:Europe/Amsterdam:primary";
const family = "calendar:v2:single:deleted:Europe/Amsterdam:family";
const oldPrimary = "calendar:v1:single:deleted:Europe/Amsterdam:primary";
const oldFamily = "calendar:v1:single:deleted:Europe/Amsterdam:family";

async function setup(tx: Transaction) {
  await tx.run("CREATE TABLE control(slot TEXT)");
  await tx.run("INSERT INTO control VALUES('owner')");
  await tx.run("CREATE TABLE evidence(revision INTEGER PRIMARY KEY)");
}

async function upgrade(deadlines: Record<string, unknown>, grant: string | null = "gmail=1,calendar='primary'") {
  const { options } = await fixture();
  const store = { path: join(options.root, "memory.db"), key: options.enrollments[0].key,
    create: true, migrations: [setup, registerGoogle, registerBatches] };
  await withTransaction(store, async tx => {
    await tx.run(grant === null ? "DELETE FROM google_access" : "UPDATE google_access SET " + grant);
    for (const [query, retry] of Object.entries(deadlines)) {
      const data = JSON.stringify({ retry, gap: false, sequence: 8, checkpoint: "old", digest: "old",
        rebuild: true, through: "2026-12-01T10:00:00Z", records: [{ item: { id: "old" }, advice: "old" }] });
      await tx.run("INSERT INTO google_batches VALUES(?,?)", [query, data]);
    }
  });
  const current = { ...store, create: false, migrations: [...store.migrations, upgradeCalendar] };
  await withTransaction(current, initializeOrigins);
  return withTransaction(current, async tx => {
    const rows = await tx.all<{ query: string; data: string }>("SELECT query,data FROM google_batches");
    return Object.fromEntries(rows.map(row => [row.query, JSON.parse(row.data)]));
  });
}

it("preserves only the active provider deadlines when importing unsealed batches", async () => {
  const now = Date.now();
  expect(await upgrade({ [mailbox]: now + 30000, [oldPrimary]: now + 40000, [primary]: now + 20000,
    [family]: now + 45000, [oldFamily]: now + 50000, unknown: now + 55000 })).toEqual({
    [mailbox]: { gap: true, sequence: 0, records: [], retry: now + 30000 },
    [primary]: { gap: true, sequence: 0, records: [], retry: now + 40000 }
  });
});

it("keeps a later current calendar deadline even after a backward clock step", async () => {
  const now = Date.now();
  expect(await upgrade({ [oldFamily]: now + 30000, [family]: now + 120000, [mailbox]: now + 45000 },
    "calendar='family'")).toEqual({ [family]: { gap: true, sequence: 0, records: [], retry: now + 120000 } });
});

it("carries a family deadline across the calendar key change", async () => {
  const retry = Date.now() + 30000;
  expect(await upgrade({ [oldFamily]: retry }, "calendar='family'")).toEqual({
    [family]: { gap: true, sequence: 0, records: [], retry }
  });
});

it("drops expired and malformed deadlines", async () => {
  const now = Date.now();
  expect(await upgrade({ [mailbox]: now - 1, [primary]: String(now + 30000), [oldPrimary]: now + 40000.5 })).toEqual({});
  expect(await upgrade({ [mailbox]: Number.MAX_SAFE_INTEGER, [primary]: -1, [oldPrimary]: true })).toEqual({});
});

it.each(["revoked=1,gmail=1,calendar='primary'", "subject='other',gmail=1,calendar='primary'"])("discards deadlines for %s", async grant => {
  const retry = Date.now() + 30000;
  expect(await upgrade({ [mailbox]: retry, [oldPrimary]: retry, [primary]: retry }, grant)).toEqual({});
});

it("discards all provider deadlines when the access row is missing", async () => {
  const retry = Date.now() + 30000;
  expect(await upgrade({ [mailbox]: retry, [oldPrimary]: retry, [primary]: retry }, null)).toEqual({});
});
