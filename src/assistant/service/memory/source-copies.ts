import type { Transaction } from "../../../core/storage/transactions.ts";
import { requireValid } from "../../../memory/engine.ts";

// Active proposal bodies can be edited. A positive revision pins a single historical title.
export async function registerCopies(tx: Transaction) {
  await tx.run(`CREATE TABLE decision_origins(id TEXT NOT NULL, revision INTEGER NOT NULL,
    token TEXT NOT NULL REFERENCES origin_history, PRIMARY KEY(id,revision,token))`);
  await tx.run(`CREATE TABLE review_origins(revision INTEGER NOT NULL REFERENCES evidence,
    token TEXT NOT NULL REFERENCES origin_history, PRIMARY KEY(revision,token))`);
  await tx.run("CREATE INDEX reviewed_by_origin ON review_origins(token,revision)");
  if ((await tx.all("SELECT 1 FROM sqlite_schema WHERE name='correlations'")).length) {
    // Older titles and drafts have no verifiable ingestion time or provider ancestry.
    await tx.run("UPDATE correlations SET proposal=NULL,commitment=NULL WHERE proposal IS NOT NULL");
    await tx.run("DELETE FROM decision_history");
  }
}

export async function registerDecisionCleanup(tx: Transaction) {
  await tx.run(`CREATE TRIGGER IF NOT EXISTS release_draft AFTER UPDATE OF proposal ON correlations
    WHEN NEW.proposal IS NULL BEGIN DELETE FROM decision_origins WHERE id=OLD.id AND revision=0; END`);
  await tx.run(`CREATE TRIGGER IF NOT EXISTS release_title AFTER DELETE ON decision_history BEGIN
    DELETE FROM decision_origins WHERE id=OLD.id AND revision=OLD.revision; END`);
}

export async function bindDecision(tx: Transaction, id: string, mail: string, event: string) {
  await tx.run("DELETE FROM decision_origins WHERE id=? AND revision=0", [id]);
  requireValid(await tx.run(`INSERT INTO decision_origins SELECT ?,0,token FROM origin_history
    WHERE token IN (?,?) AND active=1 AND suppressed=0`, [id, mail, event]) === 2);
}

export async function bindReminder(tx: Transaction, revision: number, decision: string) {
  requireValid(await tx.run(`INSERT INTO review_origins SELECT ?,token FROM decision_origins
    WHERE id=? AND revision=0`, [revision, decision]) === 2);
}

export async function bindPromise(tx: Transaction, revision: number, promise: string) {
  requireValid(await tx.run(`INSERT INTO review_origins SELECT ?,token FROM origin_history
    WHERE promise=? AND active=1 AND suppressed=0`, [revision, promise]) === 1);
}

export async function recordTitle(tx: Transaction, id: string, revision: number) {
  requireValid(await tx.run(`INSERT INTO decision_origins SELECT id,?,token FROM decision_origins
    WHERE id=? AND revision=0`, [revision, id]) === 2);
}

export async function cleanDecisions(tx: Transaction, now: number) {
  if (!(await tx.all("SELECT 1 FROM decision_origins LIMIT 1")).length) return;
  await tx.run(`UPDATE correlations SET proposal=NULL,commitment=NULL WHERE id IN (
    SELECT id FROM decision_origins JOIN origin_history USING(token)
    WHERE revision=0 AND (suppressed=1 OR expires<=?))`, [now]);
  await tx.run(`DELETE FROM decision_history WHERE (id,revision) IN (
    SELECT id,revision FROM decision_origins JOIN origin_history USING(token)
    WHERE revision>0 AND (suppressed=1 OR expires<=?))`, [now]);
}
