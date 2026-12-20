import { initializeOrigins, maintainOrigins, refreshOrigins } from "./origins.ts";
import { registerDecisionCleanup } from "./source-copies.ts";
import { deletionGuard, registerDeletion, type Registry } from "./deletion.ts";
import { linkReminderEvidence, registerAttention } from "./attention.ts";
import { registerLifecycle, type Source } from "../lifecycle.ts";
import { registerCorrelations } from "./correlations.ts";
import { registerFollowUps, type ReviewContext } from "./follow-up.ts";
import { decide } from "./decisions.ts";
import type { Advisory, Resolved } from "./advisory.ts";
import { registerBatches, upgradeCalendar } from "../google-sync.ts";
import { googleStore, registerGoogle } from "../google-store.ts";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { withTransaction, type Transaction } from "../../../core/storage/transactions.ts";
import { integer, requireValid } from "../../../memory/engine.ts";
import type { Checkpoint, Command, Enrollment, Result } from "./contract.ts";
import { fingerprint, identity } from "./keys.ts";
import { authorized, inspect } from "./read.ts";
import { write } from "./write.ts";

export async function registerMemory(tx: Transaction) {
  await tx.run("CREATE TABLE enrollments(slot TEXT PRIMARY KEY, keyId TEXT UNIQUE NOT NULL)");
  await registerDeletion(tx);
}

async function schema(tx: Transaction) {
  await tx.run(`CREATE TABLE control(singleton INTEGER PRIMARY KEY CHECK(singleton=1), slot TEXT NOT NULL,
    revision INTEGER NOT NULL, epoch INTEGER NOT NULL, receivedAt INTEGER NOT NULL,
    cursor TEXT, progress INTEGER NOT NULL)`);
  await tx.run(`CREATE TABLE evidence(revision INTEGER PRIMARY KEY, subject TEXT NOT NULL, field TEXT NOT NULL,
    assertion TEXT NOT NULL, learnedAt INTEGER NOT NULL, starts INTEGER NOT NULL, ends INTEGER, expiresAt INTEGER)`);
  await tx.run("CREATE INDEX entity ON evidence(subject,revision)");
  await tx.run("CREATE INDEX history ON evidence(field,revision)");
  for (const column of ["starts", "ends", "expiresAt"]) {
    await tx.run(`CREATE INDEX by_${column} ON evidence(${column})`);
  }
  await tx.run(`CREATE TABLE receipts(request TEXT PRIMARY KEY, digest TEXT NOT NULL,
    revision INTEGER NOT NULL, epoch INTEGER NOT NULL)`);
  await tx.run(`CREATE TABLE edges(source INTEGER REFERENCES evidence, target INTEGER REFERENCES evidence,
    kind TEXT NOT NULL, PRIMARY KEY(source,target))`);
  await tx.run("CREATE INDEX dependents ON edges(target,source)");
  await tx.run(`CREATE TABLE jobs(revision INTEGER PRIMARY KEY REFERENCES evidence, dueAt INTEGER NOT NULL)`);
  await tx.run("CREATE INDEX deadlines ON jobs(dueAt,revision)");
}

type Control = Checkpoint & { receivedAt: number };

export class ReviewBoundary extends Error {}

async function control(tx: Transaction, slot: string) {
  const [row] = await tx.all<Control>(
    "SELECT revision,epoch,cursor,progress,receivedAt FROM control WHERE singleton=1 AND slot=?", [slot]);
  if (!row) throw Error("Missing enrollment");
  return row;
}

async function retainSchedule(tx: Transaction) {
  await tx.run("ALTER TABLE evidence ADD COLUMN expectedDueAt INTEGER");
  await tx.run("UPDATE evidence SET expectedDueAt=(SELECT dueAt FROM jobs WHERE jobs.revision=evidence.revision)");
}

async function reconcileReviews(tx: Transaction, checkpoint: Checkpoint, now: number) {
  const check = await tx.all<{ integrity_check: string }>("PRAGMA integrity_check");
  requireValid(check.length === 1 && check[0]?.integrity_check === "ok" &&
    !(await tx.all("PRAGMA foreign_key_check")).length);
  const [inventory] = await tx.all<{ revisions: number; receipts: number }>(
    "SELECT COUNT(*) AS revisions,(SELECT COUNT(*) FROM receipts) AS receipts FROM evidence");
  requireValid(inventory?.revisions === checkpoint.revision && inventory.receipts === checkpoint.epoch);
  const invalid = await tx.all(`SELECT 1 FROM evidence LEFT JOIN jobs USING(revision)
    WHERE dueAt IS NOT expectedDueAt OR (dueAt IS NOT NULL AND (dueAt<0 OR json_extract(assertion,'$.kind') IS NOT 'commitment'
      OR json_extract(assertion,'$.status') IS NOT 'open'))
    UNION ALL SELECT 1 FROM edges WHERE source<=target OR kind NOT IN ('requires','supports','contradicts')
    LIMIT 1`);
  requireValid(!invalid.length);
  const [due] = await tx.all<{ earliest: number | null }>(
    `SELECT MIN(dueAt) AS earliest FROM jobs JOIN evidence e USING(revision)
     WHERE ${authorized("e")} AND dueAt<=?3`, [now, now, now]);
  requireValid(due !== undefined && (due.earliest === null || integer(due.earliest)));
}

async function registerReviewed(tx: Transaction) {
  await tx.run("CREATE TABLE reviewed(revision INTEGER PRIMARY KEY REFERENCES evidence, metadata TEXT NOT NULL)");
}

type Reviews = boolean | "reminders";

async function open(path: string, slot: string, key: Buffer, create: boolean, enabled: boolean, followUps: Reviews,
  deletion: Awaited<ReturnType<typeof deletionGuard>>, trustedClock: () => number) {
  const store = { path, key, create, migrations: [async (tx: Transaction) => {
    requireValid(create);
    await schema(tx);
    await tx.run("INSERT INTO control VALUES(1,?,0,0,0,NULL,0)", [slot]);
  }, retainSchedule] };
  const readers = [...store.migrations, registerGoogle, registerBatches, upgradeCalendar];
  const reviews = [...readers, registerReviewed];
  const extended = [...reviews, registerFollowUps];
  const combined = [...extended, registerCorrelations];
  const reminders = [...combined, registerAttention];
  const prior = followUps ? (enabled ? [combined] : [extended, combined])
    : [...(enabled ? [] : [store.migrations]), readers, reviews, extended, combined];
  const versions = followUps === "reminders" ? [reminders] : [...prior, reminders];
  // Register each optional feature only when requested. A previously upgraded enrollment
  // must still open at its own version, even when the reader is disabled.
  for (const migrations of versions) {
    if (deletion.recovering && !migrations.includes(registerReviewed)) continue;
    store.migrations = migrations;
    try {
      await withTransaction(store, async tx => {
        await control(tx, slot);
        await initializeOrigins(tx);
        if (migrations.includes(registerCorrelations)) await registerDecisionCleanup(tx);
        await deletion.open(tx);
        await maintainOrigins(tx, key, trustedClock());
        if (migrations.includes(registerAttention)) await linkReminderEvidence(tx, key);
        if (migrations.includes(registerReviewed)) await tx.all("SELECT revision,metadata FROM reviewed LIMIT 0");
      });
      break;
    } catch (error) {
      if (migrations === reminders || !(error instanceof Error) || error.message !== "Unsupported transaction schema") throw error;
    }
  }
  store.create = false;
  async function reconcileBoundary(at: number) {
    await withTransaction(store, async tx => {
      await deletion.guard(tx);
      await maintainOrigins(tx, key, at);
      await tx.run("UPDATE control SET receivedAt=MAX(receivedAt,?) WHERE slot=?", [at, slot]);
    });
  }
  async function run(command: Command | null, clock: () => number): Promise<Result> {
    const now = clock();
    let validBefore: number | null = null;
    const result = await withTransaction(store, async tx => {
      await deletion.guard(tx);
      if (!store.migrations.includes(registerReviewed)) await tx.run("CREATE TEMP VIEW reviewed AS SELECT 0 AS revision WHERE 0");
      const { receivedAt, ...checkpoint } = await control(tx, slot);
      requireValid(now >= receivedAt);
      const cutoff = await maintainOrigins(tx, key, now);
      if (!command) {
        await reconcileReviews(tx, checkpoint, now);
        await tx.run("UPDATE control SET receivedAt=?", [now]);
        return { status: "blocked" } as const;
      }
      if (command.op === "write") return write(tx, key, checkpoint, command, now);
      // A time boundary can invalidate a transitive dependency during a slow read.
      const [boundary] = await tx.all<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
        SELECT MIN(starts) AS at FROM evidence WHERE starts>?1
        UNION ALL SELECT MIN(ends) FROM evidence WHERE ends>?1
        UNION ALL SELECT MIN(expiresAt) FROM evidence WHERE expiresAt>?1)`, [now]);
      validBefore = Math.min(boundary!.at ?? Infinity, cutoff);
      const page = await inspect(tx, checkpoint, command, now);
      if (page.status === "ok" && now > receivedAt) await tx.run("UPDATE control SET receivedAt=?", [now]);
      return page;
    });
    if (command?.op !== "write") {
      const current = clock();
      requireValid(current >= now);
      if (validBefore !== null && current >= validBefore) {
        await reconcileBoundary(current);
        return { status: "blocked" };
      }
    }
    return result;
  }
  async function reviewed<T>(clock: () => number, work: (context: ReviewContext) => Promise<T>) {
    const migrations = store.migrations.includes(registerFollowUps) ? store.migrations : reviews;
    let end = 0;
    let complete: ((account: Registry) => Promise<void>) | undefined;
    const result = await withTransaction({ ...store, migrations }, async tx => {
      await deletion.guard(tx);
      const current = await control(tx, slot);
      const now = clock();
      requireValid(now >= current.receivedAt);
      const context: ReviewContext = { tx, key, current, now, slot, reminders: enabled && followUps === "reminders" };
      const cutoff = await maintainOrigins(tx, key, now);
      const view = await work(context);
      end = clock();
      requireValid(end >= now);
      if (end >= Math.min(cutoff, context.validUntil ?? Infinity)) throw new ReviewBoundary();
      if (end > now) {
        const boundary = await tx.all(`SELECT 1 FROM evidence WHERE (starts>?1 AND starts<=?2)
          OR (ends>?1 AND ends<=?2) OR (expiresAt>?1 AND expiresAt<=?2) LIMIT 1`, [now, end]);
        if (boundary.length) throw new ReviewBoundary();
      }
      await tx.run("UPDATE control SET receivedAt=?", [end]);
      if (context.deletion) complete = await deletion.fence(tx, context.deletion);
      return view;
    }).catch(async (error: unknown) => {
      // The failed review rolled back its own cleanup as well as the stale action.
      if (error instanceof ReviewBoundary) await reconcileBoundary(end);
      throw error;
    });
    store.migrations = migrations;
    await complete?.(store);
    return result;
  }
  function advisory(input: Resolved, id: string, approved: Advisory | undefined, clock: () => number, source?: Source) {
    requireValid(enabled || input.change?.followUp?.kind !== "promise");
    return reviewed(clock, context => {
      if (source) Object.assign(context, { source, scope: source.scope });
      return decide(context.tx, key, context.current, context.now, input, id, approved, followUps || input.change?.action === "forget" ? context : undefined);
    });
  }
  return { run, advisory, reviewed, google: store.migrations.includes(registerGoogle) ? googleStore(slot, work => withTransaction(store, async tx => {
    await deletion.guard(tx);
    const now = trustedClock();
    const cutoff = await maintainOrigins(tx, key, now);
    const value = await work(tx);
    const end = trustedClock();
    requireValid(end >= now && end < cutoff);
    return value;
  }), undefined, (tx, resource) => refreshOrigins(tx, key, trustedClock(), resource)) : undefined };
}

export async function openMemory(tx: Transaction, root: string, device: Buffer, initial: boolean,
  enrollments: readonly Enrollment[], clock = Date.now, enabled = false, followUps: Reviews = false,
  registry?: Registry) {
  const accounts = new Map<string, Awaited<ReturnType<typeof open>>>();
  if (enrollments.length) {
    if (!registry) {
      const files = await tx.all<{ name: string; file: string }>("PRAGMA database_list");
      const main = files.find(row => row.name === "main");
      if (!main) throw Error("Missing registry");
      registry = { path: main.file, key: device, create: false, migrations: [registerMemory, registerLifecycle] };
    }
    const registered = await tx.all<{ slot: string; keyId: string; state: string }>("SELECT slot,keyId,state FROM enrollments");
    const files = new Set(await readdir(root));
    const retained = registered.filter(row => row.state !== "removed");
    const known = new Set(retained.map(row => `memory-${row.slot}.db`));
    for (const file of files) {
      if (file.startsWith("memory-")) requireValid(known.has(file.replace(/-journal$/, "")));
    }
    for (const { slot } of retained) requireValid(files.has(`memory-${slot}.db`));
    const bindings = enrollments.map(({ scope, key, create = initial }) => {
      const id = identity(scope);
      const slot = fingerprint(device, "scope", id);
      const keyId = fingerprint(key, "enrollment", fingerprint(device, "device", ""));
      const entry = registered.find(row => row.slot === slot);
      const file = `memory-${slot}.db`;
      if (create) {
        requireValid(!entry && !files.has(file) && !registered.some(row => row.keyId === keyId));
      } else {
        if (entry?.state === "removed") {
          key.fill(0);
          return null;
        }
        requireValid(entry?.keyId === keyId);
      }
      requireValid(key.some(Boolean));
      return { id, slot, key, keyId, create, file };
    });
    for (const { id, slot, key, keyId, create, file } of bindings.filter(row => row !== null).sort((a, b) => Number(a.create) - Number(b.create))) {
      if (create) await tx.run("INSERT INTO enrollments(slot,keyId) VALUES(?,?)", [slot, keyId]);
      const deletion = await deletionGuard(tx, registry, slot, key, create);
      accounts.set(id, await open(join(root, file), slot, key, create, enabled, followUps, deletion, clock));
    }
  }
  async function reconcile(scope: Command["scope"]) {
    const account = accounts.get(identity(scope));
    if (!account) throw Error("Unavailable enrollment");
    await account.run(null, clock);
  }
  async function execute(command: Command): Promise<Result> {
    try {
      const id = identity(command.scope);
      if (command.op === "write") requireValid(id === identity(command.event.scope));
      const execute = accounts.get(id);
      if (execute) return await execute.run(command, clock);
    } catch {
      // Storage and access failures share one opaque result at the worker boundary.
    }
    return { status: "blocked" };
  }
  async function advisory(input: Resolved, id: string, approved: Advisory | undefined, source?: Source) {
    const account = accounts.get(identity(input.lease.scope));
    if (!account) throw Error("Unavailable enrollment");
    return account.advisory(input, id, approved, clock, source);
  }
  function withReviews<T>(scope: Command["scope"], work: (context: ReviewContext) => Promise<T>) {
    if (!followUps) throw Error("Unavailable enrollment");
    return withRecords(scope, work);
  }
  function withRecords<T>(scope: Command["scope"], work: (context: ReviewContext) => Promise<T>) {
    const account = accounts.get(identity(scope));
    if (!account) throw Error("Unavailable enrollment");
    return account.reviewed(clock, ctx => work(Object.assign(ctx, { scope })));
  }
  return { execute, reconcile, advisory, withReviews, withRecords, google: (scope: Command["scope"]) => accounts.get(identity(scope))?.google };
}
