import type { Transaction } from "../../core/storage/transactions.ts";

type Link = { id: string; revision: number; predecessor: number | null; chosen: number };
type Step = Link & { versions?: string[] };

export async function migrateContinuations(tx: Transaction) {
  await tx.run("ALTER TABLE exchanges ADD COLUMN predecessor INTEGER");
  await tx.run("ALTER TABLE exchanges ADD COLUMN chosen INTEGER NOT NULL DEFAULT 1");
  await tx.run(`WITH ordered AS (
    SELECT profile, revision, lag(revision) OVER (PARTITION BY profile, chat ORDER BY revision) AS previous FROM exchanges)
    UPDATE exchanges SET predecessor=ordered.previous FROM ordered
    WHERE exchanges.profile=ordered.profile AND exchanges.revision=ordered.revision`);
}

// Entries from the single-chat viewer can still arrive after the schema upgrade.
export async function importPrevious(tx: Transaction, profile: string, chat: string) {
  await tx.run(`WITH ordered AS (
    SELECT revision, lag(revision) OVER (ORDER BY revision) AS previous
    FROM exchanges WHERE profile=? AND chat IS NULL)
    UPDATE exchanges SET chat=?, id=lower(hex(randomblob(16))), predecessor=ordered.previous FROM ordered
    WHERE profile=? AND exchanges.revision=ordered.revision`, [profile, chat, profile]);
}

export function continuation<T extends Link>(rows: T[], cutoff: number): (T & Step)[] {
  const selected = new Map<number | null, T>();
  const versions = new Map<number | null, string[]>();
  for (const row of rows) {
    if (row.chosen) {
      if (selected.has(row.predecessor) || (row.predecessor !== null && row.predecessor >= row.revision)) {
        throw Error("Invalid conversation history");
      }
      selected.set(row.predecessor, row);
    }
    if (row.revision > cutoff) {
      const siblings = versions.get(row.predecessor) ?? [];
      siblings.push(row.id);
      versions.set(row.predecessor, siblings);
    }
  }
  const path: (T & Step)[] = [];
  for (let row = selected.get(null); row; row = selected.get(row.revision)) {
    const siblings = versions.get(row.predecessor);
    path.push({ ...row, ...(siblings && siblings.length > 1 && { versions: siblings }) });
  }
  return path;
}

export async function activePath(tx: Transaction, profile: string, chat: string) {
  const rows = await tx.all<Link & { cutoff: number; activity: number; sourceRead: number }>(`SELECT e.id, e.revision, predecessor, chosen, activity, sourceRead,
    MAX(p.earlier,p.accessAt) AS cutoff FROM exchanges e JOIN profiles p USING(profile)
    WHERE e.profile=? AND chat=? ORDER BY e.revision`, [profile, chat]);
  return continuation(rows, rows[0]?.cutoff ?? 0);
}

export async function choose(tx: Transaction, profile: string, chat: string, target: string) {
  const path = await activePath(tx, profile, chat);
  const old = path.find(step => step.versions?.includes(target));
  if (!old || old.id === target) return false;
  await tx.run("UPDATE exchanges SET chosen=(id=?) WHERE profile=? AND chat=? AND predecessor IS ?",
    [target, profile, chat, old.predecessor]);
  return true;
}
