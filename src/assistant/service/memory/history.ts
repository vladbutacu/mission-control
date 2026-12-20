import type { Transaction } from "../../../core/storage/transactions.ts";

export const fragment = "json_extract(e.assertion,'$.kind') IN ('quote','tentative')";

export async function selectHistory(tx: Transaction, expiredAt?: number) {
  await tx.run("CREATE TEMP TABLE removed(id INTEGER PRIMARY KEY)");
  // Clearing an account also erases replies whose citations are no longer current.
  await tx.run(`WITH RECURSIVE affected(id) AS (
    SELECT revision FROM evidence e WHERE ${fragment} AND (?1 IS NULL OR e.expiresAt<=?1)
    UNION SELECT source FROM edges JOIN affected ON target=id WHERE kind!='contradicts'
  ) INSERT INTO removed SELECT id FROM affected`, [expiredAt ?? null]);
}

export async function removeLinks(tx: Transaction) {
  await tx.run("DELETE FROM jobs WHERE revision IN (SELECT id FROM removed)");
  await tx.run("DELETE FROM review_origins WHERE revision IN (SELECT id FROM removed)");
  if ((await tx.all("SELECT 1 FROM sqlite_schema WHERE name='reviewed'")).length) {
    await tx.run("DELETE FROM reviewed WHERE revision IN (SELECT id FROM removed)");
  }
  await tx.run("DELETE FROM edges WHERE source IN (SELECT id FROM removed) OR target IN (SELECT id FROM removed)");
}

export async function eraseHistory(tx: Transaction) {
  await removeLinks(tx);
  await tx.run("DELETE FROM origin_links WHERE revision IN (SELECT id FROM removed)");
  // Retain a precedence barrier only when a surviving earlier value could become current again.
  await tx.run(`UPDATE evidence AS e SET subject='',assertion='{}',expiresAt=0,expectedDueAt=NULL,
    field=CASE WHEN EXISTS(SELECT 1 FROM evidence prior WHERE prior.field=e.field AND prior.revision<e.revision
      AND prior.subject!='' AND prior.revision NOT IN (SELECT id FROM removed))
      THEN field ELSE 'expired-'||revision END WHERE revision IN (SELECT id FROM removed)`);
  await tx.run("DROP TABLE removed");
}

export async function expireHistory(tx: Transaction, now: number) {
  const events = await tx.all(`SELECT 1 FROM evidence e WHERE expiresAt>0 AND expiresAt<=? AND ${fragment} LIMIT 1`, [now]);
  if (!events.length) return;
  await selectHistory(tx, now);
  await eraseHistory(tx);
}
