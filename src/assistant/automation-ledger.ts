import { catalogSchema } from "./automation-catalog.ts";
import { limitSchema } from "./automation-limits.ts";
import { acquireClaim, claimSchema, enqueueClaim, readClaimLease, settleClaim, type Lease } from "../core/storage/claims.ts";
import { withTransaction, type Transaction } from "../core/storage/transactions.ts";
import type { Observation, Receipt, RunStore, Watch } from "./automation-watch.ts";

async function schema(tx: Transaction) {
  await tx.run(`CREATE TABLE private_runs (
    scope TEXT NOT NULL, authorization TEXT NOT NULL, occurrence TEXT NOT NULL,
    epoch INTEGER NOT NULL, revision INTEGER NOT NULL, outcome TEXT NOT NULL, nextRun INTEGER,
    PRIMARY KEY (scope, occurrence)
  )`);
  await tx.run("CREATE INDEX private_history ON private_runs(scope, authorization)");
}

function destination(watch: Pick<Watch, "owner" | "project" | "target" | "generation" | "workflowDigest">) {
  return JSON.stringify([watch.owner, watch.project, watch.target, watch.generation, watch.workflowDigest,
    "engineering.review-status", "awaiting_review", "private.inbox"]);
}

async function conflicts(tx: Transaction) {
  await limitSchema(tx);
  await tx.run("ALTER TABLE private_runs ADD COLUMN destination TEXT");
  const rows = await tx.all<{ authorization: string }>("SELECT DISTINCT authorization FROM private_runs");
  for (const { authorization } of rows) {
    const [scope, , , generation, workflowDigest] = JSON.parse(authorization);
    const [owner, , project, target] = JSON.parse(scope);
    await tx.run("UPDATE private_runs SET destination = ? WHERE authorization = ?",
      [destination({ owner, project, target, generation, workflowDigest }), authorization]);
  }
  await tx.run("CREATE INDEX private_destination ON private_runs(destination, revision DESC, outcome)");
}

async function latestDelivery(tx: Transaction, watch: Watch) {
  const [delivery] = await tx.all<Receipt & { authorization: string }>(
    `SELECT authorization, revision, outcome FROM private_runs WHERE destination = ?
     ORDER BY revision DESC, outcome, rowid LIMIT 1`, [destination(watch)]);
  return delivery;
}

export function ledger(store: RunStore) {
  const snapshot = { path: store.path, key: Buffer.from(store.key), create: store.create, migrations: [claimSchema, schema, conflicts, catalogSchema] };
  return <T>(work: (tx: Transaction) => Promise<T>) => withTransaction(snapshot, work);
}

function scope(watch: Watch) {
  return JSON.stringify([watch.owner, watch.id, watch.project, watch.target]);
}

export function authorization(watch: Watch) {
  const t = watch.trigger;
  const trigger = t.kind === "local" ? [t.kind, t.days, t.time, t.zone]
    : t.kind === "interval" ? [t.kind, t.intervalMs] : [t.kind];
  return JSON.stringify([scope(watch), watch.revision, watch.authority, watch.generation,
    watch.workflowDigest, watch.expiresAt, trigger, watch.nextRun, ...(watch.original ? [watch.original] : [])]);
}

export async function lastRun(tx: Transaction, watch: Watch) {
  const [last] = await tx.all<Receipt>(`SELECT occurrence, epoch, revision, outcome FROM private_runs
    WHERE scope = ? AND destination = ? ORDER BY rowid DESC LIMIT 1`, [scope(watch), destination(watch)]);
  return last;
}

export async function cursor(tx: Transaction, watch: Watch) {
  const [last] = await tx.all<{ nextRun: number | null }>(
    "SELECT nextRun FROM private_runs WHERE scope = ? AND authorization = ? ORDER BY rowid DESC LIMIT 1",
    [scope(watch), authorization(watch)]);
  return last ? last.nextRun : watch.nextRun;
}

export async function migrationReceipts(tx: Transaction, watch: Watch) {
  return tx.all<Receipt & { nextRun: number | null }>(
    `SELECT occurrence, epoch, revision, outcome, nextRun FROM private_runs
    WHERE scope = ? AND authorization = ? ORDER BY rowid`, [scope(watch), authorization(watch)]);
}

export async function history(tx: Transaction, watch: Watch) {
  const receipts = await tx.all<Receipt>(`SELECT occurrence, epoch, revision, outcome FROM private_runs
    WHERE scope = ? AND authorization = ? ORDER BY rowid`, [scope(watch), authorization(watch)]);
  const latest = await latestDelivery(tx, watch);
  const notices = latest?.outcome === "waiting" && latest.authorization === authorization(watch)
    ? [{ target: watch.target, revision: latest.revision }] : [];
  return { nextRun: await cursor(tx, watch), receipts, notices };
}

function identity(watch: Watch, occurrence: string) {
  return { domain: "private", owner: watch.owner, lineage: watch.id, occurrence,
    effect: JSON.stringify(["private.inbox", watch.project, watch.target]) } as const;
}

export async function availability(tx: Transaction, watch: Watch, occurrence: string, now: number) {
  const [delivered] = await tx.all("SELECT 1 FROM private_runs WHERE scope = ? AND occurrence = ?", [scope(watch), occurrence]);
  if (delivered) return "skip";
  const prior = await readClaimLease(tx, identity(watch, occurrence));
  if (prior && prior.expiresAt > now) return "skip";
  return prior && prior.generation >= 2 ? "attempts" : "ready";
}

export async function claim(tx: Transaction, watch: Watch, occurrence: string, now: number) {
  const key = identity(watch, occurrence);
  const prior = await readClaimLease(tx, key);
  if (prior && prior.expiresAt <= now && prior.generation >= 2) return "attempts" as const;
  await enqueueClaim(tx, key, now);
  return acquireClaim(tx, key, now, 30_000);
}

export async function publish(tx: Transaction, watch: Watch, lease: Lease, source: Observation,
  nextRun: number | null, clock: () => number) {
  const [last] = await tx.all<Receipt>("SELECT revision, outcome FROM private_runs WHERE scope = ? ORDER BY rowid DESC LIMIT 1",
    [scope(watch)]);
  const outcome = source.waiting ? "waiting" : "clear";
  if (last && (source.revision < last.revision || (source.revision === last.revision && last.outcome !== outcome))) return false;
  const delivery = await latestDelivery(tx, watch);
  if (delivery && (source.revision < delivery.revision ||
      (source.revision === delivery.revision && delivery.outcome !== outcome))) return false;
  const now = clock();
  if (!(now < watch.expiresAt) || (nextRun !== null && now >= nextRun) ||
      !await settleClaim(tx, lease, now, "committed")) return false;
  await tx.run(`INSERT INTO private_runs(scope, authorization, occurrence, epoch, revision, outcome, nextRun, destination)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [scope(watch), authorization(watch), lease.key.occurrence,
    lease.generation, source.revision, outcome, nextRun, destination(watch)]);
  return delivery?.revision === source.revision ? "coalesced" as const : "committed" as const;
}
