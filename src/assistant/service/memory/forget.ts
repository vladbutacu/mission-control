import { eraseHistory, removeLinks, selectHistory } from "./history.ts";
import { eraseOrigins, suppressOrigins } from "./origins.ts";
import type { Transaction } from "../../../core/storage/transactions.ts";
import type { ReviewContext } from "./follow-up.ts";
import type { Intent } from "./deletion.ts";
import { fingerprint } from "./keys.ts";

export function suppression(key: Buffer, field: string) {
  return fingerprint(key, "suppressed-field", field);
}

// Preserve contiguous revision numbers and opaque receipts without retaining a deleted payload.
export async function selectForget(tx: Transaction, target: number) {
  await tx.run("CREATE TEMP TABLE removed(id INTEGER PRIMARY KEY)");
  await tx.run(`WITH RECURSIVE affected(id) AS (
    SELECT revision FROM evidence WHERE field=(SELECT field FROM evidence WHERE revision=?1)
    UNION SELECT copy.revision FROM review_origins copy JOIN review_origins selected USING(token)
      JOIN evidence e ON e.revision=selected.revision
      WHERE e.field=(SELECT field FROM evidence WHERE revision=?1)
    UNION SELECT source FROM edges JOIN affected ON target=id
    UNION SELECT copy.revision FROM affected
      JOIN origin_links link ON link.revision=id
      JOIN origin_links known ON known.lineage=link.lineage
      JOIN review_origins copy ON copy.token=known.token
    UNION SELECT prior.revision FROM affected JOIN evidence e ON e.revision=id
      JOIN evidence prior ON prior.field=e.field AND prior.revision<=e.revision
  ) INSERT INTO removed SELECT id FROM affected`, [target]);
}

export async function erase(tx: Transaction, key: Buffer, target: number) {
  await selectForget(tx, target);
  await suppressOrigins(tx, target);
  await removeLinks(tx);
  const fields = await tx.all<{ field: string }>("SELECT DISTINCT field FROM evidence JOIN removed ON revision=id");
  for (const { field } of fields) {
    await tx.run(`UPDATE evidence SET field=?,subject='',assertion='{}',learnedAt=0,starts=0,ends=NULL,
      expiresAt=0,expectedDueAt=NULL WHERE field=? AND revision IN (SELECT id FROM removed)`, [suppression(key, field), field]);
  }
  await eraseOrigins(tx, key);
}

export async function forget(ctx: ReviewContext, target: number, requestId: string) {
  const { tx, key, current, now } = ctx;
  const [row] = await tx.all<{ field: string }>("SELECT field FROM evidence WHERE revision=?", [target]);
  if (!row || ctx.deletion) throw Error("Invalid deletion");
  ctx.deletion = { target, request: fingerprint(key, "request", requestId), field: suppression(key, row.field),
    revision: current.revision + 1, epoch: current.epoch + 1, now };
  return applyForget(tx, key, ctx.deletion);
}

export async function clearHistory(ctx: ReviewContext, requestId: string, field: string) {
  const { key, current, now } = ctx;
  if (ctx.deletion) throw Error("Invalid deletion");
  ctx.deletion = { operation: "clear", target: 0, field, request: fingerprint(key, "request", requestId),
    revision: current.revision + 1, epoch: current.epoch + 1, now };
  return applyForget(ctx.tx, key, ctx.deletion);
}

export async function historyDigest(tx: Transaction, key: Buffer) {
  const rows = await tx.all("SELECT id FROM removed ORDER BY id");
  if (!rows.length) throw Error("Empty history");
  return fingerprint(key, "clear-history", JSON.stringify(rows));
}

export async function applyForget(tx: Transaction, key: Buffer, intent: Intent) {
  const { target, request, revision, epoch, now } = intent;
  const marker = fingerprint(key, "forget", JSON.stringify([target, request]));
  if (intent.operation === "clear") {
    await selectHistory(tx);
    if (await historyDigest(tx, key) !== intent.field) throw Error("History changed");
    await eraseHistory(tx);
  } else await erase(tx, key, target);
  await tx.run("INSERT INTO evidence VALUES(?,'',?,'{}',0,0,NULL,0,NULL)", [revision, marker]);
  await tx.run("INSERT INTO receipts VALUES(?,?,?,?)", [request, marker, revision, epoch]);
  await tx.run("UPDATE control SET revision=?,epoch=?,receivedAt=?", [revision, epoch, now]);
  return revision;
}
