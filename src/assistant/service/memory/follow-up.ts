import { reviewMailbox } from "../google-sync.ts";
import type { Intent } from "./deletion.ts";
import { forget } from "./forget.ts";
import { write } from "./write.ts";
import { coverageLifetime } from "../google-batch.ts";
import type { Transaction } from "../../../core/storage/transactions.ts";
import { requireValid, integer } from "../../../memory/engine.ts";
import type { Source } from "../lifecycle.ts";
import type { Checkpoint } from "./contract.ts";
import { fingerprint, identity } from "./keys.ts";
import { authorized } from "./read.ts";

export type FollowUp = { kind: "promise"; reference: string; revision: string }
  | { kind: "reminder"; anchor?: { id: string; revision: number; leadMinutes: number } }
  | { kind: "prerequisite"; leadMinutes?: number } | { kind: "checkpoint" };
export type ReviewContext = { tx: Transaction; key: Buffer; slot: string; now: number; current: Checkpoint;
  deletion?: Intent; validUntil?: number; reconcileAfter?: number; scope?: Source["scope"]; source?: Source; reminders?: boolean };
export type FollowItem = { id: string; revision: number; title: string; text: string; note: string;
  followUp: { ref: string; kind: FollowUp["kind"]; dueAt: number; until: number; account: string;
    through?: string; target?: number; leadMinutes?: number; prerequisite?: string; reference?: string; sourceRevision?: string } };

export async function registerFollowUps(tx: Transaction) {
  await tx.run("CREATE TABLE review_cadence(singleton INTEGER PRIMARY KEY CHECK(singleton=1), snapshot TEXT NOT NULL)");
  await tx.run(`CREATE TABLE follow_ups(revision INTEGER PRIMARY KEY REFERENCES reviewed ON DELETE CASCADE,
    eligible INTEGER NOT NULL, cutoff INTEGER NOT NULL, grantEpoch INTEGER,
    surfaced INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0, floor INTEGER NOT NULL DEFAULT 0)`);
  await tx.run("CREATE INDEX reconsider ON follow_ups(eligible,revision)");
}

type Row = { revision: number; eligible: number; cutoff: number; grantEpoch: number | null;
  surfaced: number; generation: number; floor: number; metadata: string; subject: string; prerequisite: string | null };

async function* dueRows(tx: Transaction, now: number) {
  let eligible = -1;
  let revision = 0;
  const limit = 12;
  for (;;) {
    const rows: Row[] = await tx.all<Row>(`SELECT f.*,e.subject,r.metadata,
      (SELECT p.subject FROM edges JOIN evidence p ON p.revision=target
        WHERE source=f.revision AND kind='requires') AS prerequisite
      FROM follow_ups f INDEXED BY reconsider JOIN evidence e USING(revision) JOIN reviewed r USING(revision)
      WHERE eligible<=?3 AND (f.eligible,f.revision)>(?4,?5) AND ${authorized("e")}
      ORDER BY f.eligible,f.revision LIMIT ?6`, [now, now, now, eligible, revision, limit]);
    yield* rows;
    if (rows.length < limit) return;
    ({ eligible, revision } = rows.at(-1)!);
  }
}

async function withdraw(tx: Transaction, revision: number) {
  await tx.run("UPDATE follow_ups SET surfaced=0,generation=generation+1 WHERE revision=? AND surfaced=1", [revision]);
}

export async function followUps(ctx: ReviewContext, source: Source, mode: "read" | "check" | "paused") {
  const { tx, now, key, reconcileAfter = 0 } = ctx;
  requireValid(!!ctx.scope && identity(ctx.scope) === identity(source.scope) && integer(source.epoch) &&
    integer(reconcileAfter) && reconcileAfter <= now);
  const items: FollowItem[] = [];
  if (mode === "paused" || source.state !== "active") {
    await tx.run("UPDATE follow_ups SET surfaced=0,generation=generation+1 WHERE surfaced=1");
    return { items, nextAt: null, waiting: false, examined: 0 };
  }
  const [future] = await tx.all<{at: number}>(`SELECT eligible AS at FROM follow_ups INDEXED BY reconsider
    JOIN evidence e USING(revision) WHERE eligible>?3 AND ${authorized("e")} ORDER BY eligible,revision LIMIT 1`,
    [now, now, now]);
  let next = future?.at ?? Infinity;
  let overdue = Infinity;
  let waiting = false;
  let examined = 0;
  let inventory: ReturnType<typeof reviewMailbox> | undefined;
  for await (const row of dueRows(tx, now)) {
    examined++;
    const { revision, cutoff, subject, prerequisite, grantEpoch } = row;
    const { nextStep, due, followUp } = JSON.parse(row.metadata) as
      { nextStep: string; due: { from: number }; followUp: FollowUp };
    const { kind } = followUp;
    if (kind === "reminder" && !ctx.reminders) continue;
    if (kind === "promise" && source.google?.gmail && !source.google.reauthorize) {
      inventory ??= reviewMailbox(tx, ctx.slot, source.epoch);
    }
    const mailbox = await inventory;
    const status = kind === "promise" ? mailbox?.status(followUp.reference, followUp.revision) : undefined;
    if (now >= cutoff || (kind === "promise" && (mailbox?.grant !== grantEpoch || status === "answered" || status === "lost"))) {
      await tx.run("DELETE FROM follow_ups WHERE revision=?", [revision]);
      continue;
    }
    next = Math.min(next, cutoff);
    let text = "The agreed checkpoint is due.";
    let dueAt = due.from;
    const details: Partial<FollowItem["followUp"]> = {};
    if (kind === "reminder") {
      dueAt = row.eligible;
      text = "You asked Sam to remind you.";
    } else if (kind === "promise") {
      const floor = Math.max(row.floor, reconcileAfter);
      if (floor > row.floor) await tx.run("UPDATE follow_ups SET floor=? WHERE revision=?", [floor, revision]);
      const through = mailbox?.through;
      const at = Date.parse(through ?? "");
      if (status !== "current" || !through || !(at >= Math.max(floor, dueAt) && at <= now && now < at + coverageLifetime)) {
        waiting = true;
        await withdraw(tx, revision);
        continue;
      }
      next = Math.min(next, at + coverageLifetime);
      details.through = through;
      details.reference = followUp.reference;
      details.sourceRevision = followUp.revision;
      text = "No later message in this thread through " + through + ".";
    } else if (kind === "prerequisite") {
      const { leadMinutes } = followUp;
      if (!leadMinutes || !prerequisite) continue;
      dueAt -= leadMinutes * 60000;
      Object.assign(details, { target: due.from, prerequisite, leadMinutes });
      text = prerequisite + " is still open. The last start is " + leadMinutes + " minutes before the target.";
    }
    if (mode === "read" && !row.surfaced) {
      overdue = Math.min(overdue, row.eligible);
      continue;
    }
    const id = fingerprint(key, "follow-up", JSON.stringify([ctx.slot, revision, kind]));
    const ref = fingerprint(key, "follow-up-action", JSON.stringify([id, row.generation, source.epoch,
      kind === "promise" ? mailbox?.sequence : null]));
    if (!row.surfaced) await tx.run("UPDATE follow_ups SET surfaced=1 WHERE revision=?", [revision]);
    items.push({ id, revision, title: subject, text, note: nextStep,
      followUp: { ref, account: source.scope.account, kind, dueAt, until: cutoff, ...details } });
  }
  ctx.validUntil = Math.min(ctx.validUntil ?? Infinity, next);
  next = Math.min(next, overdue);
  return { items, nextAt: Number.isFinite(next) ? next : null, waiting, examined };
}

export async function respondToFollowUp(ctx: ReviewContext, source: Source, ref: string,
  action: "snooze" | "dismiss" | "handled" | "abandon" | "forget") {
  const { tx, current, key, now } = ctx;
  const view = await followUps(ctx, source, "read");
  const item = view.items.find(entry => entry.followUp.ref === ref);
  if (!item) return false;
  const { revision, title } = item;
  if (action === "snooze") {
    await tx.run("UPDATE follow_ups SET eligible=MIN(cutoff,?),generation=generation+1,surfaced=0 WHERE revision=?",
      [now + 3_600_000, revision]);
    return true;
  }
  const requestId = fingerprint(key, "follow-up-response", ref);
  if (action === "forget") {
    await forget(ctx, revision, requestId);
    return true;
  }
  if (action === "handled" || action === "abandon") {
    const { scope } = source;
    const result = await write(tx, key, current, { op: "write", scope,
      event: { scope, subject: title, requestId, from: now, until: null, expectedRevision: current.revision,
        assertion: { kind: "commitment", owner: "user", status: action === "handled" ? "complete" : "abandoned" } } }, now, true);
    if (result.status !== "ok") return false;
    await tx.run("INSERT INTO reviewed VALUES(?,'{}')", [result.revision]);
  } else if (action !== "dismiss") return false;
  await tx.run("DELETE FROM follow_ups WHERE revision=?", [revision]);
  return true;
}
