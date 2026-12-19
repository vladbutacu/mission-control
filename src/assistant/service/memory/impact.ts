import type { Transaction } from "../../../core/storage/transactions.ts";
import { historyDigest, selectForget } from "./forget.ts";
import { fragment, selectHistory } from "./history.ts";
import { fingerprint } from "./keys.ts";
import { losingSupport, suppressedTokens } from "./origins.ts";
import { authorized, pinned } from "./read.ts";

export type RecordImpact = { history: number; details: number; reminders: number; checks: number; kept: number; sources: number };
const saved = "EXISTS(SELECT 1 FROM reviewed r WHERE r.revision=e.revision)";
export const readable = `${authorized("e")} AND json_extract(e.assertion,'$.kind') IN
  ('quote','tentative','fact','preference','commitment')`;

export async function totals(tx: Transaction, now: number) {
  const [row] = await tx.all<{ saved: number; history: number }>(`SELECT
    COUNT(*) FILTER(WHERE ${saved}) AS saved, (SELECT COUNT(*) FROM evidence e WHERE ${fragment}) AS history
    FROM evidence e WHERE ${readable}`, [now, now, now]);
  return row!;
}

async function selectChange(tx: Transaction, target: number) {
  await tx.run("CREATE TEMP TABLE removed(id INTEGER PRIMARY KEY)");
  await tx.run(`WITH RECURSIVE affected(id) AS (
    SELECT ? UNION SELECT source FROM edges JOIN affected ON target=id
    WHERE ${pinned}
  ) INSERT INTO removed SELECT id FROM affected`, [target]);
}

type Selection = { action: "clear" } | { action: "correct" | "stop" | "forget"; target: number };

export async function impact(tx: Transaction, key: Buffer, now: number, edit: Selection) {
  if (edit.action === "clear") await selectHistory(tx);
  else if (edit.action === "forget") await selectForget(tx, edit.target);
  else await selectChange(tx, edit.target);
  const sources = edit.action === "forget" ? await tx.all<{ token: string }>(`SELECT token FROM origin_history WHERE suppressed=0
    AND token IN (${suppressedTokens}) ORDER BY token`, [edit.target]) : [];
  if (sources.length) {
    await tx.run(`${losingSupport("preview")} INSERT OR IGNORE INTO removed SELECT id FROM lost`,
      [JSON.stringify(sources.map(row => row.token)), now]);
  }
  const [counts] = await tx.all<Pick<RecordImpact, "history" | "details" | "kept">>(`SELECT
    COUNT(*) FILTER(WHERE ${fragment}) AS history, COUNT(*) FILTER(WHERE NOT (${fragment})) AS details,
    (SELECT COUNT(*) FROM evidence e WHERE ${readable} AND ${saved}
      AND e.revision NOT IN (SELECT id FROM removed)) AS kept
    FROM evidence e JOIN removed ON e.revision=id WHERE e.subject!=''`, [now, now, now]);
  const tables = await tx.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE name IN ('reminders','follow_ups')");
  const has = (table: string) => tables.some(row => row.name === table);
  const reminders = has("reminders") ? await tx.all(`SELECT revision,snapshot FROM reminders
    WHERE revision IN (SELECT id FROM removed) ORDER BY revision`) : [];
  const checks = has("follow_ups") ? await tx.all(`SELECT f.* FROM follow_ups f JOIN reviewed USING(revision)
    WHERE revision IN (SELECT id FROM removed) AND json_extract(metadata,'$.followUp.kind')!='reminder'
    ORDER BY revision`) : [];
  const result: RecordImpact = { ...counts!, reminders: reminders.length, checks: checks.length, sources: sources.length };
  const selection = counts!.history || counts!.details ? await historyDigest(tx, key) : null;
  await tx.run("DROP TABLE removed");
  const coverage = await tx.all("SELECT query,json_extract(data,'$.sequence') AS sequence FROM google_batches ORDER BY query");
  const digest = fingerprint(key, "record-impact", JSON.stringify([selection, sources, checks, reminders, coverage]));
  return { result, selection, digest };
}
