import type { Transaction } from "../../../core/storage/transactions.ts";
import { exact, integer, label, requireValid } from "../../../memory/engine.ts";
import type { Checkpoint, Command, Item, Job, Relation, Result, Write } from "./contract.ts";

export function currentOrigin(at: "?2" | "?3") {
  return `h.active=1 AND h.gap=0 AND h.suppressed=0 AND h.expires>${at} AND h.covered<=${at} AND h.validUntil>${at}`;
}

export function active(row: string) {
  // Select the correction before checking retention. An expired correction cannot reveal its predecessor.
  return `${row}.learnedAt<=?1 AND ${row}.starts<=?2 AND (${row}.ends IS NULL OR ${row}.ends>?2)
    AND (${row}.expiresAt IS NULL OR ${row}.expiresAt>?3)
    AND (NOT EXISTS(SELECT 1 FROM origin_links l WHERE l.revision=${row}.revision)
      OR EXISTS(SELECT 1 FROM origin_links l JOIN origin_history h USING(token)
        WHERE l.revision=${row}.revision AND ${currentOrigin("?3")}))
    AND NOT EXISTS(SELECT 1 FROM evidence newer WHERE newer.field=${row}.field
      AND newer.revision>${row}.revision AND newer.learnedAt<=?1 AND newer.starts<=?2
      AND (newer.ends IS NULL OR newer.ends>?2))`;
}

// A reviewed next step also pins the prerequisite revision the user saw.
export const pinned = "(kind='supports' OR (kind='requires' AND EXISTS(SELECT 1 FROM reviewed WHERE revision=source)))";

export function supportChain(seed: string) {
  return `WITH RECURSIVE support(id) AS (
    ${seed} UNION SELECT target FROM edges JOIN support ON source=id WHERE ${pinned})`;
}

export function authorized(row: string) {
  return `${active(row)} AND NOT EXISTS(
    ${supportChain(`SELECT target FROM edges WHERE source=${row}.revision AND ${pinned}`)}
    SELECT 1 FROM support LEFT JOIN evidence cited ON cited.revision=id
      WHERE cited.revision IS NULL OR NOT (${active("cited")}))`;
}

export async function inspect(tx: Transaction, checkpoint: Checkpoint, command: Exclude<Command, Write>, now: number): Promise<Result> {
  const { op } = command;
  const fields = { inspect: ["subject", "knownAt", "effectiveAt"], due: ["after"], reverse: ["revision", "after"] };
  requireValid(Object.keys(command).every(name => ["op", "scope", ...fields[op]].includes(name)));
  if (op === "inspect") {
    const { subject, knownAt = now, effectiveAt = now } = command;
    requireValid(label(subject) && integer(knownAt) && knownAt <= now && integer(effectiveAt));
    const rows = await tx.all<Omit<Item, "assertion"> & { assertion: string }>(
      `SELECT subject,revision,learnedAt,starts AS "from",ends AS until,assertion,expiresAt
      FROM evidence e WHERE ${authorized("e")} AND e.subject=?4 ORDER BY revision DESC LIMIT 13`,
      [knownAt, effectiveAt, now, subject]);
    const items = rows.slice(0, 12).map(row => ({ ...row, assertion: JSON.parse(row.assertion) }));
    return { status: "ok", op, ...checkpoint, items, truncated: rows.length > 12 };
  }
  if (op === "due") {
    const { after } = command;
    if (after !== undefined) {
      exact(after, "dueAt", "revision");
      requireValid(integer(after.dueAt) && integer(after.revision));
    }
    const jobs = await tx.all<Job>(
      `SELECT j.revision,j.dueAt FROM jobs j JOIN evidence e ON e.revision=j.revision
       WHERE ${authorized("e")} AND j.dueAt<=?3 AND (j.dueAt,j.revision)>(?4,?5)
       ORDER BY j.dueAt,j.revision LIMIT 13`, [now, now, now, after?.dueAt ?? -1, after?.revision ?? 0]);
    return { status: "ok", op, ...checkpoint, jobs: jobs.slice(0, 12), next: jobs.length > 12 ? jobs[11]! : null };
  }
  if (op === "reverse") {
    const { revision, after = 0 } = command;
    requireValid(integer(revision) && revision > 0 && integer(after));
    const links = await tx.all<Relation>(
      `SELECT source AS revision,kind FROM evidence t
       JOIN evidence prior ON prior.field=t.field
       JOIN edges ON target=prior.revision JOIN evidence e ON e.revision=source
       WHERE t.revision=?4 AND source>?5 AND ${authorized("e")} AND ${authorized("t")}
       AND ((kind='requires' AND json_extract(t.assertion,'$.status')='open')
         OR (kind!='requires' AND target=t.revision)) ORDER BY source LIMIT 13`, [now, now, now, revision, after]);
    return { status: "ok", op, ...checkpoint, links: links.slice(0, 12), next: links.length > 12 ? links[11]!.revision : null };
  }
  return { status: "blocked" };
}
