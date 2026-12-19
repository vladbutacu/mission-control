import type { SyncInput, SyncResult } from "./google-batch.ts";
import type { GoogleRequest, GoogleResult, PermissionAction, Permissions } from "./google.ts";
import { lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { withTransaction, type Transaction } from "../../core/storage/transactions.ts";
import { exact, integer, requireValid } from "../../memory/engine.ts";
import type { MemoryScope } from "../memory-revisions.ts";
import type { Command, Enrollment, Result } from "./memory/contract.ts";
import { fingerprint, identity } from "./memory/keys.ts";
import type { openMemory } from "./memory/store.ts";

export type Lease = { scope: MemoryScope; epoch: number };
export type Source = Lease & { google?: Permissions; cleanupBlocked?: true; state: "active" | "paused" | "disconnected" | "deleting" | "removed" };
export type Change = Lease & { action: PermissionAction | "pause" | "resume" | "disconnect" | "purge" | "finish" };
type Registry = Parameters<typeof withTransaction>[0];
type Memory = Awaited<ReturnType<typeof openMemory>>;
type Row = Pick<Source, "state" | "epoch"> & { slot: string };

export async function registerLifecycle(tx: Transaction) {
  await tx.run("ALTER TABLE enrollments ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0");
  await tx.run(`ALTER TABLE enrollments ADD COLUMN state TEXT NOT NULL DEFAULT 'active'
    CHECK(state IN ('active','paused','disconnected','deleting','removed'))`);
}

// Register one entry per independently retained store. Evidence, receipts, dependencies,
// derived views and pending reviews share a single enrollment database and erasure unit.
const owners = [{
  files: (slot: string) => [`memory-${slot}.db-journal`, `memory-${slot}.db`],
  reconcile: (memory: Memory, scope: MemoryScope) => memory.reconcile(scope),
}];

async function remove(tx: Transaction, root: string, slot: string) {
  requireValid(/^[0-9a-f]{64}$/.test(slot));
  for (const owner of owners) {
    for (const name of owner.files(slot)) {
      const path = join(root, name);
      await unlink(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      const remaining = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      requireValid(!remaining);
    }
  }
  if ((await tx.all("SELECT 1 FROM sqlite_schema WHERE name='grant_epochs'")).length) {
    await tx.run("DELETE FROM grant_epochs WHERE slot=?", [slot]);
  }
  await tx.run("DELETE FROM deletion_authority WHERE slot=?", [slot]);
  requireValid(await tx.run(`UPDATE enrollments SET state='removed',epoch=epoch+1,keyId='removed-'||slot
    WHERE slot=? AND state='deleting'`, [slot]) === 1);
}

export async function recover(tx: Transaction, root: string) {
  for (const { slot } of await tx.all<Row>("SELECT slot FROM enrollments WHERE state='deleting'")) {
    await remove(tx, root, slot);
  }
}

function destination(current: Source["state"], action: Change["action"]): Source["state"] | undefined {
  if (current === "active" && action === "pause") return "paused";
  if (current === "paused" && action === "resume") return "active";
  if ((current === "active" || current === "paused") && action === "disconnect") return "disconnected";
  if (current === "disconnected" && action === "purge") return "deleting";
  if (current === "deleting" && action === "finish") return "removed";
}

export function lifecycle(store: Registry, root: string, enrollments: readonly Enrollment[], memory: Memory,
  google?: ReturnType<Memory["google"]>, onLoss?: (source: Source) => void) {
  const blocked = new Set<string>();
  const bindings = new Map(enrollments.map(entry => [fingerprint(store.key, "scope", identity(entry.scope)), entry]));
  async function rows(tx: Transaction) {
    if (!bindings.size) return [];
    return tx.all<Row>("SELECT slot,state,epoch FROM enrollments ORDER BY rowid");
  }
  async function sources(): Promise<Source[]> {
    const result: Source[] = await withTransaction(store, async tx => (await rows(tx)).flatMap(({ slot, state, epoch }) => {
      const entry = bindings.get(slot);
      const failure = state === "deleting" && blocked.has(slot) ? { cleanupBlocked: true as const } : {};
      return entry ? [{ scope: entry.scope, state, epoch, ...failure }] : [];
    }));
    if (google && result[0]?.state === "active") result[0].google = await google.permissions(result[0].epoch);
    return result;
  }
  async function checked(tx: Transaction, lease: Lease, lostGrant?: number) {
    const slot = fingerprint(store.key, "scope", identity(lease.scope));
    const current = (await rows(tx)).find(entry => entry.slot === slot);
    if (!bindings.has(slot) || !current || !integer(lease.epoch)) throw Error("Stale source");
    if (lostGrant === undefined) requireValid(current.epoch === lease.epoch);
    else requireValid((await tx.all("SELECT 1 FROM grant_epochs WHERE slot=? AND epoch=?", [slot, lostGrant])).length === 1);
    return current;
  }
  async function apply(input: Change, lostGrant?: number): Promise<Source | null> {
    let cleanup: string | undefined;
    try {
      exact(input, "scope", "epoch", "action");
      return await withTransaction(store, async tx => {
        const current = await checked(tx, input, lostGrant);
        if (google && current.state !== "deleting") await google.permissions(current.epoch);
        let state = destination(current.state, input.action);
        let permissions;
        if (!state && google && (current.state === "active" || (lostGrant !== undefined && current.state === "paused"))) {
          permissions = await google.change(input.action, current.epoch);
          if (!permissions) return null;
          requireValid(await tx.run("UPDATE grant_epochs SET epoch=? WHERE slot=?", [current.epoch + 1, current.slot]) === 1);
          state = current.state;
        }
        if (!state) return null;
        if (input.action === "pause") await google?.invalidate();
        const { slot } = current;
        if (state === "active" && !permissions) {
          for (const owner of owners) await owner.reconcile(memory, input.scope);
        }
        if (state === "removed") {
          cleanup = slot;
          bindings.get(slot)!.key.fill(0);
          await remove(tx, root, slot);
        } else {
          requireValid(await tx.run("UPDATE enrollments SET state=?,epoch=epoch+1 WHERE slot=? AND epoch=?",
            [state, slot, current.epoch]) === 1);
        }
        if (!permissions) google?.suspend();
        return { scope: input.scope, epoch: current.epoch + 1, state, ...(permissions && { google: permissions }) };
      });
    } catch {
      if (cleanup) blocked.add(cleanup);
      return null;
    }
  }
  async function access(command: Command, epoch: number): Promise<Result> {
    try {
      return await withTransaction(store, async tx => {
        const lease = { scope: command.scope, epoch };
        if ((await checked(tx, lease)).state !== "active") return { status: "blocked" } as const;
        return memory.execute(command);
      });
    } catch {
      return { status: "blocked" };
    }
  }
  async function readGoogle(input: GoogleRequest, signal: AbortSignal, confirm: () => Promise<boolean>): Promise<GoogleResult> {
    if (!google) return { state: "blocked", reason: "denied" };
    try {
      const revoke = { scope: { ...input.scope }, epoch: input.epoch, action: "revoke" } as const;
      return await google.read(input, async () => (await sources())[0], signal, confirm, async grant => {
        const source = await apply(revoke, grant);
        if (source) onLoss?.(source);
      });
    } catch { return { state: "blocked", reason: "retry" }; }
  }
  async function project() {
    const source = google && (await sources())[0];
    if (google && source?.state === "active") return google.project(source.epoch);
  }
  async function syncGoogle(input: SyncInput, signal: AbortSignal, confirm: () => Promise<boolean>): Promise<SyncResult> {
    try {
      const active = async () => {
        const source = (await sources())[0];
        return source?.state === "active" && source.epoch === input.epoch && identity(source.scope) === identity(input.scope);
      };
      if (!google || !await active()) return { state: "blocked", reason: "denied" };
      return await google.sync(input, signal, async () => await confirm() && await active(), async grant => {
        const source = await apply({ scope: input.scope, epoch: input.epoch, action: "revoke" }, grant);
        if (source) onLoss?.(source);
      });
    } catch { return { state: "blocked", reason: "invalid" }; }
  }
  return { sources, syncGoogle, project, change: (input: Change) => apply(input), memory: access, readGoogle };
}
