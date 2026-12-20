import type { Transaction } from "../../../core/storage/transactions.ts";
import { exact, integer, requireValid } from "../../../memory/engine.ts";
import type { Write } from "./contract.ts";
import { memoryKey } from "../../memory-revisions.ts";
import { authorized, supportChain } from "./read.ts";

// A future edit can also expose an earlier prerequisite when a temporary exception ends.
// Check every interval in which the new requirement could be active, without a hop limit.
async function cycle(tx: Transaction, start: string, goal: string, from: number, until: number | null, now: number) {
  if (start === goal) return true;
  const rows = await tx.all(`WITH RECURSIVE
    boundary(at) AS (
      SELECT ?1 UNION SELECT starts FROM evidence WHERE starts>?1 AND starts<?2
      UNION SELECT ends FROM evidence WHERE ends>?1 AND ends<?2
    ),
    path(subject,at) AS (
      SELECT ?3,at FROM boundary
      UNION SELECT dest.subject,path.at FROM path
      JOIN evidence src ON src.subject=path.subject
      JOIN edges ON source=src.revision AND kind='requires'
      JOIN evidence dest ON dest.revision=target
      WHERE src.starts<=path.at AND (src.ends IS NULL OR src.ends>path.at)
        AND (src.expiresAt IS NULL OR src.expiresAt>path.at)
        AND NOT EXISTS(SELECT 1 FROM evidence newer WHERE newer.field=src.field
          AND newer.revision>src.revision AND newer.starts<=path.at AND (newer.ends IS NULL OR newer.ends>path.at))
    ) SELECT 1 FROM path WHERE subject=?4 LIMIT 1`,
    [Math.max(from, now), until ?? Number.MAX_SAFE_INTEGER, start, goal]);
  return rows.length > 0;
}

export async function dependencies(tx: Transaction, command: Write, now: number) {
  const { event, links = [], dueAt } = command;
  const open = event.assertion.kind === "commitment" && event.assertion.status === "open";
  requireValid(dueAt === undefined || (open && integer(dueAt)));
  requireValid(Array.isArray(links) && links.length <= 64);
  const seen = new Set<number>();
  for (const edge of links) {
    exact(edge, "revision", "kind");
    requireValid(["requires", "supports", "contradicts"].includes(edge.kind) &&
      integer(edge.revision) && edge.revision > 0 && !seen.has(edge.revision));
    seen.add(edge.revision);
    const [target] = await tx.all<{ subject: string; assertion: string }>(
      `SELECT subject,assertion FROM evidence e WHERE ${authorized("e")} AND revision=?4`,
      [now, now, now, edge.revision]);
    if (!target) return false;
    if (edge.kind === "supports") {
      const [superseded] = await tx.all(`${supportChain("SELECT ?1")}
        SELECT 1 FROM support JOIN evidence ON revision=id
        WHERE field=?2 AND (?3 IS NULL OR starts<?3) AND (ends IS NULL OR ends>?4) LIMIT 1`,
        [edge.revision, memoryKey(event), event.until, event.from]);
      if (superseded) return false;
    }
    if (edge.kind === "requires") {
      const assertion = JSON.parse(target.assertion);
      if (!open || assertion.kind !== "commitment" || assertion.status !== "open" ||
          await cycle(tx, target.subject, event.subject, event.from, event.until, now)) return false;
    }
  }
  return true;
}
