import type { Transaction } from "./transactions.ts";

export interface ClaimKey {
  domain: "engineering" | "private";
  owner: string;
  lineage: string;
  occurrence: string;
  effect: string;
}

export interface Lease {
  key: ClaimKey;
  generation: number;
  expiresAt: number;
}

type Status = "pending" | "claimed" | "dispatched" | "committed" | "uncertain";

const active = "status IN ('claimed','dispatched','uncertain')";

export async function claimSchema(tx: Transaction) {
  await tx.run(`CREATE TABLE IF NOT EXISTS automation_claims (
    scope TEXT NOT NULL, occurrence TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','claimed','dispatched','committed','uncertain')),
    generation INTEGER NOT NULL DEFAULT 0, expiresAt INTEGER,
    PRIMARY KEY (scope, occurrence)
  )`);
  await tx.run(`CREATE UNIQUE INDEX IF NOT EXISTS active_claim ON automation_claims(scope)
    WHERE ${active}`);
}

function identity({ domain, owner, lineage, effect, occurrence }: ClaimKey) {
  if ((domain !== "engineering" && domain !== "private") ||
      [owner, lineage, effect, occurrence].some(value => typeof value !== "string" || !value.trim() || value.includes("\0"))) {
    throw Error("Invalid claim identity");
  }
  const scope = JSON.stringify([domain, owner, lineage, effect, domain === "private" ? occurrence : null]);
  return [scope, occurrence] as const;
}

function checkTime(now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw Error("Invalid claim time");
}

export async function enqueueClaim(tx: Transaction, key: ClaimKey, now: number) {
  checkTime(now);
  await tx.run(`INSERT INTO automation_claims(scope, occurrence, status) VALUES (?, ?, 'pending')
    ON CONFLICT(scope, occurrence) DO NOTHING`, identity(key));
}

const match = "scope = ? AND occurrence = ?";

async function expire(tx: Transaction, scope: string, now: number) {
  checkTime(now);
  await tx.run(`UPDATE automation_claims SET status = CASE status WHEN 'claimed' THEN 'pending' ELSE 'uncertain' END
    WHERE scope = ? AND ${active} AND status != 'uncertain' AND expiresAt <= ?`,
    [scope, now]);
}

export async function claimStatus(tx: Transaction, key: ClaimKey, now: number) {
  await expire(tx, identity(key)[0], now);
  const [row] = await tx.all<{ status: Status }>(`SELECT status FROM automation_claims WHERE ${match}`, identity(key));
  return row?.status;
}

export async function readClaimLease(tx: Transaction, key: ClaimKey): Promise<Lease | undefined> {
  const [row] = await tx.all<Omit<Lease, "key">>(`SELECT generation, expiresAt FROM automation_claims
    WHERE ${match} AND ${active}`, identity(key));
  return row && { key: { ...key }, ...row };
}

async function busy(tx: Transaction, scope: string, now: number) {
  await expire(tx, scope, now);
  const rows = await tx.all(`SELECT 1 FROM automation_claims
    WHERE scope = ? AND ${active}`, [scope]);
  return rows.length !== 0;
}

export async function engineeringBusy(tx: Transaction, owner: string, lineage: string, effect: string, now: number) {
  const [scope] = identity({ domain: "engineering", owner, lineage, effect, occurrence: "*" });
  // Only the owner or explicit recovery may expire dispatched work. A scheduler
  // probe can arrive before the first post-wake write accounts for sleep.
  const dispatched = await tx.all("SELECT 1 FROM automation_claims WHERE scope = ? AND status = 'dispatched'", [scope]);
  return dispatched.length > 0 || busy(tx, scope, now);
}

export async function acquireClaim(tx: Transaction, key: ClaimKey, now: number, leaseMs: number) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw Error("Invalid lease duration");
  checkTime(now + leaseMs);
  const id = identity(key);
  if (await busy(tx, id[0], now)) return undefined;
  const changed = await tx.run(`UPDATE automation_claims SET generation = generation + 1, expiresAt = ?, status = 'claimed'
    WHERE ${match} AND status = 'pending'`, [now + leaseMs, ...id]);
  return changed === 1 ? readClaimLease(tx, key) : undefined;
}

async function transition(tx: Transaction, lease: Lease, now: number, from: Status, to: Status) {
  checkTime(now);
  return await tx.run(`UPDATE automation_claims SET status = ? WHERE ${match}
    AND generation = ? AND status = ? AND expiresAt > ? AND expiresAt = ?`,
    [to, ...identity(lease.key), lease.generation, from, now, lease.expiresAt]) === 1;
}

export async function markDispatched(tx: Transaction, lease: Lease, now: number) {
  return transition(tx, lease, now, "claimed", "dispatched");
}

export async function settleClaim(tx: Transaction, lease: Lease, now: number, outcome: "committed" | "uncertain") {
  if (outcome !== "committed" && outcome !== "uncertain") throw Error("Invalid settlement");
  if (lease.key.domain === "private" && outcome === "committed" &&
      await transition(tx, lease, now, "claimed", outcome)) return true;
  return transition(tx, lease, now, "dispatched", outcome);
}

export async function reconcileClaim(tx: Transaction, lease: Lease, now: number, decision: "committed" | "retry") {
  if (decision !== "committed" && decision !== "retry") throw Error("Invalid reconciliation");
  await expire(tx, identity(lease.key)[0], now);
  return await tx.run(`UPDATE automation_claims SET status = ? WHERE ${match}
    AND generation = ? AND status = 'uncertain'`,
    [decision === "retry" ? "pending" : "committed", ...identity(lease.key), lease.generation]) === 1;
}

export async function uncertainEngineeringLease(
  tx: Transaction, owner: string, lineage: string, effect: string, now: number
): Promise<Lease | undefined> {
  const key = { domain: "engineering", owner, lineage, effect } as const;
  const [scope] = identity({ ...key, occurrence: "*" });
  await expire(tx, scope, now);
  const [row] = await tx.all<{ occurrence: string }>(
    "SELECT occurrence FROM automation_claims WHERE scope = ? AND status = 'uncertain'", [scope]);
  return row && readClaimLease(tx, { ...key, occurrence: row.occurrence });
}

export async function interruptEngineeringDispatches(tx: Transaction, owner: string, effect: string) {
  const dispatched = await tx.all<{ scope: string }>("SELECT scope FROM automation_claims WHERE status = 'dispatched'");
  for (const { scope } of dispatched) {
    const [domain, storedOwner, , storedEffect] = JSON.parse(scope);
    if (domain === "engineering" && storedOwner === owner && storedEffect === effect) {
      await tx.run("UPDATE automation_claims SET status = 'uncertain' WHERE scope = ? AND status = 'dispatched'", [scope]);
    }
  }
}

export async function engineeringReviews(tx: Transaction, owner: string, effect: string, now: number) {
  checkTime(now);
  const rows = await tx.all<{ scope: string; occurrence: string; generation: number }>(
    `SELECT scope, occurrence, generation FROM automation_claims
     WHERE status = 'uncertain' OR (status = 'dispatched' AND expiresAt <= ?)`, [now]);
  return rows.flatMap(row => {
    const [domain, storedOwner, lineage, storedEffect] = JSON.parse(row.scope);
    if (domain !== "engineering" || storedOwner !== owner || storedEffect !== effect) return [];
    return [{ lineage: String(lineage), occurrence: row.occurrence, generation: row.generation }];
  });
}

export async function extendSleepingDispatch(tx: Transaction, lease: Lease, deadline: number, now: number) {
  checkTime(deadline);
  if (lease.key.domain !== "engineering" || deadline <= now || deadline <= lease.expiresAt) return false;
  return await tx.run(`UPDATE automation_claims SET expiresAt = ? WHERE ${match}
    AND generation = ? AND status = 'dispatched' AND expiresAt = ?`,
    [deadline, ...identity(lease.key), lease.generation, lease.expiresAt]) === 1;
}
