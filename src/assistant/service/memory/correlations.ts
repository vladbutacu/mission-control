import type { Transaction } from "../../../core/storage/transactions.ts";
import { exact, integer, requireValid } from "../../../memory/engine.ts";
import { reviewObservations } from "../google-sync.ts";
import { coverageLifetime } from "../google-batch.ts";
import { calendarTime } from "../google-calendar.ts";
import type { Lease, Source } from "../lifecycle.ts";
import type { ReviewContext } from "./follow-up.ts";
import { fingerprint, identity } from "./keys.ts";
import { authorized, supportChain } from "./read.ts";
import { originKey } from "./origins.ts";
import { bindDecision, recordTitle } from "./source-copies.ts";

const historyLifetime = 30 * 86400000;

export async function registerCorrelations(tx: Transaction) {
  await tx.run(`CREATE TABLE correlations(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,
    commitment INTEGER REFERENCES reviewed,proposal TEXT,eligible INTEGER NOT NULL,hidden INTEGER NOT NULL DEFAULT 0)`);
  await tx.run("CREATE TABLE decision_inputs(digest TEXT PRIMARY KEY)");
  await tx.run(`CREATE TABLE decision_requests(request TEXT PRIMARY KEY,digest TEXT NOT NULL,
    commitment INTEGER REFERENCES reviewed ON DELETE CASCADE)`);
  await tx.run(`CREATE TABLE decision_history(id TEXT NOT NULL,revision INTEGER NOT NULL,
    state TEXT NOT NULL,at INTEGER NOT NULL,reason TEXT NOT NULL,title TEXT NOT NULL,
    commitment INTEGER REFERENCES reviewed ON DELETE CASCADE)`);
  await tx.run("CREATE INDEX decision_retention ON decision_history(at)");
  await tx.run(`CREATE TRIGGER revoke_decisions AFTER UPDATE ON google_access
    WHEN NEW.epoch<>OLD.epoch OR NEW.revoked=1 BEGIN
      UPDATE correlations SET proposal=NULL,commitment=NULL;
      DELETE FROM decision_requests;
      DELETE FROM decision_history;
    END`);
  await tx.run(`CREATE TRIGGER forget_decisions BEFORE DELETE ON reviewed BEGIN
    UPDATE correlations SET proposal=NULL,commitment=NULL WHERE commitment=OLD.revision;
  END`);
}

type Reference = { id: string; revision: string };
type Preview = { priority: "routine" | "important"; expiresAt: number; layout?: string;
  draft?: { recipient: string; body: string }; move?: { start: string; end: string } };
export type Correlation = Preview & { lease: Lease; key: string; mail: Reference;
  event: Reference & { resource: "primary" | "family" }; commitment?: number;
  title: string; reason: string; nextStep: string };
export type DecisionChoice = { ref: string; requestId: string; action: "rate" | "reject" | "defer" | "edit"; body?: string };
export type CorrelationItem = { id: string; revision: number; title: string; note: string; text: string;
  decision: Preview & { ref: string; account: string; mail: { revision: string; excerpt: string; received?: string };
    event: { revision: string; resource: "primary" | "family"; title: string; start: string; end: string;
      allDay: boolean; timeZone: "Europe/Amsterdam" };
    commitment?: { subject: string; revision: number; due?: { from: number; until: number } } } };
export type DecisionRecord = { id: string; revision: number; state: "rated" | "rejected" | "withdrawn" | "expired" | "deferred";
  at: number; reason: string; title?: string };

type Inventory = NonNullable<Awaited<ReturnType<typeof reviewObservations>>>;
type Row = { id: string; revision: number; proposal: string; eligible: number; hidden: number };
type View = { items: CorrelationItem[]; history: DecisionRecord[]; nextAt: number | null; accepted: boolean };

function text(value: string, limit = 512) {
  return typeof value === "string" && value.length <= limit && !!value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function draftBody(value: string) {
  return typeof value === "string" && value.length <= 4096 && text(value.replace(/\r?\n/g, " "), 4096);
}

function valid(change: Correlation | DecisionChoice, source: Source, now: number) {
  try {
    if ("action" in change) {
      exact(change, "action", "requestId", "ref", ...(change.action === "edit" ? ["body"] : []));
      return text(change.requestId, 128) && text(change.ref, 64) && ["rate","reject","defer","edit"].includes(change.action)
        && (change.action !== "edit" || draftBody(change.body!));
    }
    const { mail, event, lease, commitment, draft, move, layout } = change;
    exact(change, "lease","key","mail","event","title","reason","nextStep","priority","expiresAt",
      ...["commitment","draft","move","layout"].filter(field => Object.hasOwn(change, field)));
    exact(mail, "id", "revision");
    exact(event, "id", "revision", "resource");
    exact(lease, "scope", "epoch");
    if (draft !== undefined) {
      exact(draft, "recipient", "body");
      requireValid(draftBody(draft.body) && text(draft.recipient, 254) &&
        /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(draft.recipient));
    }
    if (move !== undefined) exact(move, "start", "end");
    return lease.epoch === source.epoch && identity(lease.scope) === identity(source.scope) &&
      event.resource === source.google?.calendar && text(change.key, 128) && text(change.title, 160) &&
      text(change.reason) && text(change.nextStep) && (change.priority === "routine" || change.priority === "important") &&
      integer(change.expiresAt) && change.expiresAt > now && Number.isFinite(new Date(change.expiresAt).getTime()) &&
      (commitment === undefined || (integer(commitment) && commitment > 0)) &&
      (layout === undefined || (typeof layout === "string" && layout.length <= 2048));
  } catch {
    return false;
  }
}

async function reviewedCommitment({ tx, now }: ReviewContext, revision: number) {
  const [row] = await tx.all<{ subject: string; revision: number; starts: number | null; until: number | null }>(
    `SELECT subject,e.revision,json_extract(metadata,'$.due.from') AS starts,json_extract(metadata,'$.due.until') AS until
      FROM evidence e JOIN reviewed USING(revision)
      WHERE e.revision=?4 AND ${authorized("e")} AND json_extract(assertion,'$.kind')='commitment'
      AND json_extract(assertion,'$.status')='open'`, [now, now, now, revision]);
  if (!row || (row.until !== null && row.until <= now)) return;
  const [boundary] = await tx.all<{ at: number | null }>(
    `${supportChain("SELECT ?1")}
      SELECT MIN(at) AS at FROM (
        SELECT ends AS at FROM evidence JOIN support ON revision=id
        UNION ALL SELECT expiresAt FROM evidence JOIN support ON revision=id
        UNION ALL SELECT newer.starts FROM evidence e JOIN support ON e.revision=id
          JOIN evidence newer ON newer.field=e.field AND newer.revision>e.revision WHERE newer.starts>?2
      )`, [revision, now]);
  const commitment = { revision: row.revision, subject: row.subject,
    ...(row.starts !== null && row.until !== null && { due: { from: row.starts, until: row.until } }) };
  return { commitment, until: Math.min(row.until ?? Infinity, boundary?.at ?? Infinity) };
}

async function evidence(ctx: ReviewContext, inventory: Inventory, p: Correlation) {
  const event = inventory.event(p.event.id);
  if (event?.change === "delete") return "Event cancelled";
  if (event?.kind !== "occurrence" || event.revision !== p.event.revision) return "Event changed";
  const mail = inventory.message(p.mail.id);
  if (!mail || mail.revision !== p.mail.revision || !mail.payload.excerpt) return "Message changed";
  if (mail.status === "waiting") return;
  if (mail.status !== "current") return "Thread changed";
  const { title, start, end, allDay, timeZone } = event.payload;
  if (p.move) {
    try {
      calendarTime(p.move.start, allDay);
      calendarTime(p.move.end, allDay);
      requireValid(p.move.start < p.move.end);
    } catch {
      return "Invalid time";
    }
  }
  const reviewed = p.commitment && await reviewedCommitment(ctx, p.commitment);
  if (p.commitment && !reviewed) return "Commitment changed";
  const { received, excerpt } = mail.payload;
  const proof = {
    event: { resource: p.event.resource, revision: event.revision, title, start, end, allDay, timeZone },
    mail: { revision: mail.revision, excerpt, ...(received && { received }) },
    ...(reviewed && { commitment: reviewed.commitment }),
  };
  return { until: reviewed ? reviewed.until : Infinity, proof };
}

async function propose(ctx: ReviewContext, inventory: Inventory, p: Correlation) {
  if (typeof await evidence(ctx, inventory, p) !== "object") return false;
  const id = fingerprint(ctx.key, "decision", JSON.stringify([ctx.slot, inventory.grant, p.key]));
  const digest = fingerprint(ctx.key, "decision-input", JSON.stringify([ctx.slot, inventory.grant, p.mail.id,
    p.mail.revision, p.event.resource, p.event.id, p.event.revision, p.commitment]));
  if (!await ctx.tx.run("INSERT OR IGNORE INTO decision_inputs VALUES(?)", [digest])) return false;
  await ctx.tx.run(`INSERT INTO correlations VALUES(?,1,?,?,0,0) ON CONFLICT(id) DO UPDATE SET
    revision=revision+1,commitment=excluded.commitment,proposal=excluded.proposal,eligible=0,hidden=0`,
    [id, p.commitment ?? null, JSON.stringify(p)]);
  await bindDecision(ctx.tx, id, originKey(ctx.key, { resource: "mailbox", ...p.mail }), originKey(ctx.key, p.event));
  return true;
}

async function record(ctx: ReviewContext, row: Row, p: Correlation, state: DecisionRecord["state"], reason: string) {
  const at = state === "expired" ? p.expiresAt : ctx.now;
  await ctx.tx.run("INSERT INTO decision_history VALUES(?,?,?,?,?,?,?)",
    [row.id, row.revision, state, at, reason, p.title, p.commitment ?? null]);
  await recordTitle(ctx.tx, row.id, row.revision);
  if (state !== "deferred") await ctx.tx.run("UPDATE correlations SET proposal=NULL,commitment=NULL WHERE id=?", [row.id]);
}

function receipt(ctx: ReviewContext, choice: DecisionChoice) {
  const request = fingerprint(ctx.key, "decision-request", choice.requestId);
  const digest = fingerprint(ctx.key, "decision-choice", JSON.stringify([choice.ref, choice.action, choice.body]));
  return { request, digest };
}

async function choose(ctx: ReviewContext, row: Row, p: Correlation, choice: DecisionChoice) {
  const { action, body } = choice;
  if (action === "edit" && (!p.draft || p.draft.body === body)) return false;
  const { request, digest } = receipt(ctx, choice);
  await ctx.tx.run("INSERT INTO decision_requests VALUES(?,?,?)", [request, digest, p.commitment ?? null]);
  if (action === "rate" || action === "reject") {
    await record(ctx, row, p, action === "rate" ? "rated" : "rejected", action === "rate" ? "Rated" : "Rejected");
    return true;
  }
  if (action === "edit") {
    p.draft!.body = body!;
    delete p.layout;
  } else {
    await record(ctx, row, p, "deferred", "Deferred for one hour");
    row.eligible = ctx.now + 3_600_000;
  }
  row.revision++;
  await ctx.tx.run("UPDATE correlations SET revision=?,eligible=?,proposal=? WHERE id=?",
    [row.revision, row.eligible, JSON.stringify(p), row.id]);
  return true;
}

export async function expireHistory(ctx: ReviewContext) {
  await ctx.tx.run("DELETE FROM decision_history WHERE at<=?", [ctx.now - historyLifetime]);
  const [earliest] = await ctx.tx.all<{ at: number }>("SELECT at FROM decision_history ORDER BY at LIMIT 1");
  if (!earliest) return null;
  const next = earliest.at + historyLifetime;
  ctx.validUntil = Math.min(ctx.validUntil ?? Infinity, next);
  return next;
}

export async function correlations(ctx: ReviewContext, source: Source, change?: Correlation | DecisionChoice): Promise<View> {
  const { now, tx, slot, key } = ctx;
  const view: View = { items: [], history: [], nextAt: null, accepted: false };
  if (!ctx.scope || identity(ctx.scope) !== identity(source.scope) || !integer(source.epoch) ||
      source.state !== "active" || !source.google?.gmail || !source.google.calendar || source.google.reauthorize) return view;
  const inventory = await reviewObservations(tx, slot, source.epoch, source.google.calendar);
  if (!inventory) return view;
  let next = Infinity;
  const fresh = inventory.through.map(value => {
    const at = Date.parse(value ?? "");
    if (!(at >= (ctx.reconcileAfter ?? 0) && at <= now && now < at + coverageLifetime)) return false;
    next = Math.min(next, at + coverageLifetime);
    return true;
  }).every(Boolean);
  if (!fresh || !change || !valid(change, source, now)) change = undefined;
  if (change && "lease" in change) view.accepted = await propose(ctx, inventory, change);
  if (change && "action" in change) {
    const { request, digest } = receipt(ctx, change);
    const [existing] = await tx.all<{ digest: string }>("SELECT digest FROM decision_requests WHERE request=?", [request]);
    if (existing) {
      view.accepted = existing.digest === digest;
      change = undefined;
    }
  }
  const rows = await tx.all<Row>("SELECT id,revision,proposal,eligible,hidden FROM correlations WHERE proposal IS NOT NULL ORDER BY id");
  for (const row of rows) {
    const p: Correlation = JSON.parse(row.proposal);
    if (p.expiresAt <= now) {
      await record(ctx, row, p, "expired", "Decision expired");
      continue;
    }
    const linked = await evidence(ctx, inventory, p);
    if (typeof linked === "string") {
      await record(ctx, row, p, "withdrawn", linked);
      continue;
    }
    next = Math.min(next, p.expiresAt, linked?.until ?? Infinity);
    if (!fresh || !linked) {
      if (!row.hidden) await tx.run("UPDATE correlations SET hidden=1 WHERE id=?", [row.id]);
      continue;
    }
    if (row.hidden || p.lease.epoch !== source.epoch) {
      p.lease.epoch = source.epoch;
      row.revision++;
      await tx.run("UPDATE correlations SET revision=?,proposal=?,hidden=0 WHERE id=?", [row.revision, JSON.stringify(p), row.id]);
    }
    const reference = () => fingerprint(key, "decision-ref", JSON.stringify([slot, row.id, row.revision,
      source.epoch, inventory.sequences, p]));
    if (row.eligible <= now && change && "action" in change && change.ref === reference()) {
      view.accepted = await choose(ctx, row, p, change);
      if (view.accepted && (change.action === "rate" || change.action === "reject")) continue;
    }
    if (row.eligible > now) {
      next = Math.min(next, row.eligible);
      continue;
    }
    const { priority, expiresAt, draft, move, layout } = p;
    view.items.push({ id: row.id, revision: row.revision, title: p.title, text: p.nextStep, note: p.reason,
      decision: { ref: reference(), account: source.scope.account, priority, expiresAt, ...linked.proof,
        ...(draft && { draft }), ...(move && { move }), ...(layout && { layout }) } });
  }
  next = Math.min(next, await expireHistory(ctx) ?? Infinity);
  ctx.validUntil = Math.min(ctx.validUntil ?? Infinity, next);
  view.nextAt = Number.isFinite(next) ? next : null;
  view.history = await tx.all<DecisionRecord>("SELECT id,revision,state,at,reason,title FROM decision_history ORDER BY rowid DESC LIMIT 50");
  return view;
}
