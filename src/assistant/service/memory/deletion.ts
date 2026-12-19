import { maintainOrigins } from "./origins.ts";
import { selectHistory } from "./history.ts";
import { randomBytes } from "node:crypto";
import { withTransaction, type Transaction } from "../../../core/storage/transactions.ts";
import { requireValid } from "../../../memory/engine.ts";
import { fingerprint } from "./keys.ts";
import { applyForget, suppression } from "./forget.ts";

export type Registry = Parameters<typeof withTransaction>[0];
export type Intent = { operation?: "clear"; target: number; revision: number; epoch: number; request: string; now: number; field: string };
type Authority = { seal: string; pending: string | null };
type Pending = { intent: Intent; next: string; previous: string };

export async function registerDeletion(tx: Transaction) {
  await tx.run("CREATE TABLE deletion_authority(slot TEXT PRIMARY KEY REFERENCES enrollments, seal TEXT NOT NULL, pending TEXT)");
}

// Only the owner schema migration can authorize a first seal on an existing account.
// The deterministic seed lets an interrupted import recognize its own committed account.
export async function importDeletion(tx: Transaction, device: Buffer) {
  if ((await tx.all("SELECT 1 FROM sqlite_schema WHERE name='deletion_authority'")).length) return;
  await registerDeletion(tx);
  const rows = await tx.all<{ slot: string; keyId: string }>("SELECT slot,keyId FROM enrollments WHERE state!='removed'");
  for (const { slot, keyId } of rows) {
    const seal = fingerprint(device, "import", JSON.stringify([slot, keyId]));
    await tx.run("INSERT INTO deletion_authority VALUES(?,?,?)", [slot, seal, fingerprint(device, "initial", slot + seal)]);
  }
}

function nonce() {
  return randomBytes(32).toString("hex");
}

async function read(tx: Transaction, slot: string) {
  const [authority] = await tx.all<Authority>("SELECT seal,pending FROM deletion_authority WHERE slot=?", [slot]);
  if (!authority || !/^[a-f0-9]{64}$/.test(authority.seal)) throw Error("Missing deletion authority");
  return authority;
}

export async function deletionGuard(registry: Transaction, store: Registry, slot: string, key: Buffer, create: boolean) {
  if (create) await registry.run("INSERT INTO deletion_authority VALUES(?,?,NULL)", [slot, nonce()]);
  const authority = await read(registry, slot);
  let seal = authority.seal;
  let locked = false;
  function sign(value: string) {
    return fingerprint(key, "deletion", JSON.stringify([slot, value]));
  }
  // Earlier writers must reject a pending batch before attempting a single-target replay.
  function pendingSeal(pending: string) {
    const { intent } = JSON.parse(pending) as Pending;
    return intent.operation === "clear" ? sign("clear:" + pending) : sign(pending);
  }
  async function token(tx: Transaction) {
    const rows = await tx.all<{ token: string }>("SELECT token FROM deletion_seal");
    if (rows.length !== 1 || !rows[0]) throw Error("Missing deletion seal");
    return rows[0].token;
  }
  async function matches(tx: Transaction, expected: string) {
    const value = await token(tx);
    if (value === sign(expected)) return true;
    const revision = Number(value.split(":")[0]);
    if (!Number.isSafeInteger(revision) || revision <= 0) return false;
    const [row] = await tx.all<{ field: string }>(`SELECT field FROM evidence
      WHERE revision=? AND subject='' AND assertion='{}' AND expiresAt=0`, [revision]);
    return !!row && value === revision + ":" + sign(JSON.stringify([expected, revision, row.field]));
  }
  async function check(tx: Transaction, expected = seal) {
    requireValid(await matches(tx, expected));
  }
  async function replace(tx: Transaction, next: string, intent: Intent) {
    const { target, request, revision } = intent;
    const marker = fingerprint(key, "forget", JSON.stringify([target, request]));
    const value = revision + ":" + sign(JSON.stringify([next, revision, marker]));
    await check(tx);
    requireValid(await tx.run("UPDATE deletion_seal SET token=?", [value]) === 1);
  }
  async function finish(tx: Transaction, next: string, pending: string, expected = pendingSeal(pending)) {
    requireValid(await tx.run("UPDATE deletion_authority SET seal=?,pending=NULL WHERE slot=? AND seal=? AND pending=?",
      [next, slot, expected, pending]) === 1);
    seal = next;
  }
  async function verify(tx: Transaction, intent: Intent, next: string) {
    await check(tx, next);
    const { request, revision, epoch, target, field } = intent;
    const marker = fingerprint(key, "forget", JSON.stringify([target, request]));
    if (intent.operation === "clear") {
      const completed = await tx.all(`SELECT 1 FROM control c JOIN receipts r USING(revision,epoch)
        JOIN evidence e USING(revision) WHERE c.slot=? AND c.revision=? AND c.epoch=? AND r.request=?
        AND r.digest=? AND e.field=r.digest`, [slot, revision, epoch, request, marker]);
      await selectHistory(tx);
      requireValid(completed.length === 1 && !(await tx.all("SELECT 1 FROM removed LIMIT 1")).length);
      await tx.run("DROP TABLE removed");
      return;
    }
    const rows = await tx.all(`SELECT 1 FROM control c JOIN receipts r USING(revision,epoch)
      JOIN evidence e USING(revision) JOIN evidence t ON t.revision=?
      WHERE c.slot=? AND c.revision=? AND c.epoch=? AND r.request=? AND r.digest=? AND e.field=r.digest
        AND t.field=? AND t.subject='' AND t.assertion='{}' AND t.expiresAt=0
        AND NOT EXISTS(SELECT 1 FROM reviewed WHERE revision=t.revision)
        AND NOT EXISTS(SELECT 1 FROM jobs WHERE revision=t.revision)
        AND NOT EXISTS(SELECT 1 FROM edges WHERE source=t.revision OR target=t.revision)`,
    [target, slot, revision, epoch, request, marker, field]);
    requireValid(rows.length === 1);
  }
  const pending = authority.pending;
  const legacy = pending === fingerprint(store.key, "initial", slot + seal);
  async function open(tx: Transaction) {
    if (create || (legacy && !(await tx.all("SELECT 1 FROM sqlite_schema WHERE name='deletion_seal'")).length)) {
      await tx.run("CREATE TABLE deletion_seal(token TEXT NOT NULL)");
      await tx.run("INSERT INTO deletion_seal VALUES(?)", [sign(seal)]);
    }
    if (pending === null) return check(tx);
    if (legacy) {
      await check(tx);
      return finish(registry, seal, pending, seal);
    }
    requireValid(pendingSeal(pending) === seal);
    const { intent, next, previous } = JSON.parse(pending) as Pending;
    seal = previous;
    if (await matches(tx, seal)) {
      if (intent.operation === "clear") {
        requireValid(intent.target === 0 && (await tx.all(
          "SELECT 1 FROM control WHERE revision=? AND epoch=? AND receivedAt<=?",
          [intent.revision - 1, intent.epoch - 1, intent.now])).length === 1);
        await maintainOrigins(tx, key, intent.now);
      } else {
        const [row] = await tx.all<{ field: string }>(`SELECT field FROM evidence, control
          WHERE evidence.revision=? AND control.revision=? AND epoch=? AND receivedAt<=?`,
        [intent.target, intent.revision - 1, intent.epoch - 1, intent.now]);
        requireValid(!!row && suppression(key, row.field) === intent.field);
      }
      await applyForget(tx, key, intent);
      await replace(tx, next, intent);
    }
    await verify(tx, intent, next);
    await finish(registry, next, pending);
  }
  async function guard(tx: Transaction) {
    requireValid(!locked);
    await check(tx);
  }
  async function fence(tx: Transaction, intent: Intent) {
    const next = nonce();
    const pending = JSON.stringify({ intent, next, previous: seal });
    locked = true;
    await withTransaction(store, async authorityTx => {
      requireValid(await authorityTx.run("UPDATE deletion_authority SET pending=?,seal=? WHERE slot=? AND seal=? AND pending IS NULL",
        [pending, pendingSeal(pending), slot, seal]) === 1);
    });
    await replace(tx, next, intent);
    return async (account: Registry) => {
      await withTransaction(account, accountTx => verify(accountTx, intent, next));
      await withTransaction(store, authorityTx => finish(authorityTx, next, pending));
      locked = false;
    };
  }
  return { open, guard, fence, recovering: pending !== null && !legacy };
}
