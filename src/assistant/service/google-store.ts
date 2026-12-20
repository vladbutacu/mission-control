import type { Resource } from "./google-batch.ts";
import { batches, invalidateBatches } from "./google-sync.ts";
import type { Transaction } from "../../core/storage/transactions.ts";
import { requireValid } from "../../memory/engine.ts";
import { createReader, permissionChange, simulatedGoogle, validateGoogle, type GoogleRequest,
  type GoogleResult, type GoogleTransport, type Permissions } from "./google.ts";
import type { Change, Source } from "./lifecycle.ts";
import { identity } from "./memory/keys.ts";

type Access = <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
type Row = { epoch: number; gmail: number; calendar: Permissions["calendar"]; revoked: number };

export async function registerGoogle(tx: Transaction) {
  await tx.run(`CREATE TABLE google_access(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    subject TEXT NOT NULL, gmail INTEGER NOT NULL CHECK(gmail IN (0,1)),
    calendar TEXT CHECK(calendar IN ('primary','family')), revoked INTEGER NOT NULL CHECK(revoked IN (0,1)),
    epoch INTEGER NOT NULL CHECK(epoch>=0))`);
  await tx.run("INSERT INTO google_access SELECT 1,slot,0,NULL,0,0 FROM control");
  await tx.run("CREATE TABLE google_progress(resource TEXT PRIMARY KEY, checkpoint TEXT NOT NULL)");
}

export function googleStore(subject: string, access: Access, transport: GoogleTransport = simulatedGoogle(subject),
  refresh?: (tx: Transaction, resource?: Resource) => Promise<void>) {
  let reader: ReturnType<typeof createReader> | undefined;
  function suspend() {
    // Stop reads while the durable grant marker decides whether a late denial still applies.
    reader?.suspend();
    reader = undefined;
  }
  async function current(tx: Transaction, epoch: number, marker?: number): Promise<{ permissions: Permissions; grant: number }> {
    const [row] = await tx.all<Row>("SELECT gmail,calendar,revoked,epoch FROM google_access WHERE singleton=1 AND subject=?", [subject]);
    if (!row || (row.revoked && (row.gmail || row.calendar))) throw Error("Invalid permissions");
    // A crash between the enrollment and registry commits must never promote an older lease.
    if (marker !== undefined && (row.epoch > epoch || marker !== row.epoch)) {
      await tx.run("UPDATE google_access SET gmail=0,calendar=NULL,revoked=1,epoch=?", [marker]);
      await tx.run("DELETE FROM google_progress");
      await tx.run("DELETE FROM google_batches");
      await refresh?.(tx);
      return { permissions: { gmail: false, calendar: null, reauthorize: true }, grant: marker };
    }
    requireValid(row.epoch <= epoch);
    return { permissions: { gmail: !!row.gmail, calendar: row.calendar, reauthorize: !!row.revoked }, grant: row.epoch };
  }
  async function change(action: Change["action"], epoch: number) {
    const { permissions: previous } = await access(tx => current(tx, epoch));
    const next = permissionChange(previous, action);
    if (!next) return null;
    if (!next.reauthorize && !await createReader(subject, transport).authorize(next, AbortSignal.timeout(5000))) return null;
    await access(async tx => {
      if (previous.calendar && previous.calendar !== next.calendar) await invalidateBatches(tx, previous.calendar);
      if (next.reauthorize) {
        await tx.run("DELETE FROM google_progress");
        await tx.run("DELETE FROM google_batches");
      }
      requireValid(await tx.run("UPDATE google_access SET gmail=?,calendar=?,revoked=?,epoch=? WHERE subject=?",
        [Number(next.gmail), next.calendar, Number(next.reauthorize), epoch + 1, subject]) === 1);
      await refresh?.(tx);
    });
    suspend();
    return next;
  }
  async function read(input: GoogleRequest, source: () => Promise<Source | undefined>,
    signal: AbortSignal, confirm: () => Promise<boolean>, onLoss: (grant: number) => Promise<void>): Promise<GoogleResult> {
    validateGoogle(input);
    async function active() {
      const row = await source();
      return row?.state === "active" && row.epoch === input.epoch && identity(row.scope) === identity(input.scope);
    }
    if (!await active()) return { state: "blocked", reason: "denied" };
    const { permissions, previous, grant } = await access(async tx => ({
      ...await current(tx, input.epoch),
      previous: (await tx.all<{checkpoint: string}>("SELECT checkpoint FROM google_progress WHERE resource=?", [input.resource]))[0]?.checkpoint ?? null,
    }));
    reader ??= createReader(subject, transport, permissions, () => onLoss(grant));
    const result = await reader.read(input, permissions, previous, signal);
    if (result.state === "blocked") return result;
    if (!await confirm()) return { state: "blocked", reason: "retry" };
    if (!await active()) return { state: "blocked", reason: "denied" };
    await access(async tx => {
      const { permissions: now, grant: latest } = await current(tx, input.epoch);
      requireValid(latest === grant);
      requireValid(now.gmail === permissions.gmail && now.calendar === permissions.calendar && !now.reauthorize);
      signal.throwIfAborted();
      const changed = result.previous === null
        ? await tx.run("INSERT OR IGNORE INTO google_progress VALUES(?,?)", [result.resource, result.checkpoint])
        : await tx.run("UPDATE google_progress SET checkpoint=? WHERE resource=? AND checkpoint=?",
          [result.checkpoint, result.resource, result.previous]);
      requireValid(changed === 1);
      signal.throwIfAborted();
    });
    return result;
  }
  async function permissions(epoch: number, marker?: number) {
    return (await access(tx => current(tx, epoch, marker))).permissions;
  }
  const batch = batches(subject, access, current, refresh);
  async function sync(input: Parameters<typeof batch.sync>[0], signal: AbortSignal,
    confirm: () => Promise<boolean>, onLoss: (grant: number) => Promise<void>) {
    return batch.sync(input, signal, confirm, async (request, checkpoint, permissions, grant) => {
      reader ??= createReader(subject, transport, permissions, () => onLoss(grant));
      return reader.read(request, permissions, checkpoint, signal);
    }, onLoss);
  }
  return { permissions, change, read, suspend, invalidate: () => access(async tx => { await invalidateBatches(tx); await refresh?.(tx); }), sync, project: batch.project };
}
