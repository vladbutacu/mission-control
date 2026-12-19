import type { Transaction } from "../../../core/storage/transactions.ts";
import { bindReminder } from "./source-copies.ts";
import { integer, requireValid } from "../../../memory/engine.ts";
import type { Source } from "../lifecycle.ts";
import type { ReviewState } from "../review-options.ts";
import type { CorrelationItem } from "./correlations.ts";
import type { FollowItem, ReviewContext } from "./follow-up.ts";
import { fingerprint, identity } from "./keys.ts";
import { authorized } from "./read.ts";

export type Delivery = { ref: string; client: string; step: "attempt" | "receive" | "present" | "acknowledge";
  permission: "denied" | "default" | "granted" | "unavailable" };
export type Notice = { id: string; revision: number; ref: string; from: number; until: number;
  state: "queued" | "suppressed" | "attempted" | "received" | "presented" | "acknowledged" | "uncertain" | "expired" | "withdrawn";
  attemptedAt?: number; receivedAt?: number; presentedAt?: number; acknowledgedAt?: number;
  permission?: Delivery["permission"]; title?: string; account?: string; historyLabel?: string; historyOnly?: true };
export type Digest = { at: number; nextAt: number; items: { id: string; revision: number }[] };
type Input = { check: boolean; state: ReviewState["state"]; rows: FollowItem[]; suspended?: ReadonlySet<number>;
  decisions: CorrelationItem[]; delivery?: Delivery };
type Result = { notices: Notice[]; digest?: Digest; nextAt: number | null; accepted: boolean; validFor?: number };

export async function registerAttention(tx: Transaction) {
  await tx.run(`CREATE TABLE reminders(revision INTEGER PRIMARY KEY REFERENCES reviewed ON DELETE CASCADE,
    epoch INTEGER NOT NULL, snapshot TEXT NOT NULL, removeAt INTEGER, anchor TEXT, material TEXT)`);
  await tx.run(`CREATE TABLE reminder_history(revision INTEGER NOT NULL REFERENCES reviewed ON DELETE CASCADE,
    epoch INTEGER NOT NULL, snapshot TEXT NOT NULL, removeAt INTEGER NOT NULL)`);
  await tx.run("CREATE TABLE briefing(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, epoch INTEGER NOT NULL, firstAt INTEGER NOT NULL)");
  await tx.run(`CREATE TRIGGER invalidate_briefing AFTER UPDATE ON correlations
    WHEN NEW.proposal IS NULL OR NEW.revision<>OLD.revision OR NEW.hidden=1 BEGIN
      DELETE FROM briefing WHERE id=OLD.id;
    END`);
}

function windowFor({ key, slot }: ReviewContext, epoch: number, revision: number, from: number, until: number): Notice {
  const id = fingerprint(key, "follow-up", JSON.stringify([slot, revision, "reminder"]));
  const ref = fingerprint(key, "notice", JSON.stringify([id, epoch, from, until]));
  return { id, revision, ref, from, until, state: "queued" };
}

export async function queueReminder(ctx: ReviewContext, epoch: number, revision: number, due: { from: number; until: number },
  anchor?: { id: string; revision: number }) {
  requireValid(integer(epoch) && integer(revision) && integer(due.from) && integer(due.until) &&
    due.from < due.until && due.until > ctx.now && Number.isFinite(new Date(due.until).getTime()));
  const notice = windowFor(ctx, epoch, revision, due.from, due.until);
  let material: string | null = null;
  if (anchor) {
    const [row] = await ctx.tx.all<{ proposal: string }>(
      "SELECT proposal FROM correlations WHERE id=? AND revision=? AND hidden=0 AND proposal IS NOT NULL", [anchor.id, anchor.revision]);
    if (!row) throw Error("Appointment changed");
    material = fingerprint(ctx.key, "reminder-decision", row.proposal);
  }
  await ctx.tx.run("INSERT INTO reminders(revision,epoch,snapshot,anchor,material) VALUES(?,?,?,?,?)",
    [revision, epoch, JSON.stringify({ notice }), anchor?.id ?? null, material]);
  if (anchor) {
    await bindReminder(ctx.tx, revision, anchor.id);
    await linkReminderEvidence(ctx.tx, ctx.key, revision);
  }
}

// Keep the dependency even when a decision is withdrawn and its draft is discarded.
export async function linkReminderEvidence(tx: Transaction, key: Buffer, revision?: number) {
  const rows = await tx.all<{ source: number; target: number; material: string; proposal: string }>(
    `SELECT r.revision AS source,c.commitment AS target,r.material,c.proposal
     FROM reminders r JOIN correlations c ON c.id=r.anchor
     WHERE (?1 IS NULL OR r.revision=?1) AND c.commitment<r.revision AND c.proposal IS NOT NULL
       AND NOT EXISTS(SELECT 1 FROM edges WHERE source=r.revision AND target=c.commitment)`, [revision ?? null]);
  for (const row of rows) {
    if (row.material === fingerprint(key, "reminder-decision", row.proposal)) {
      await tx.run("INSERT INTO edges VALUES(?,?,'supports')", [row.source, row.target]);
    }
  }
}

const day = 86400000;
const hour = 3600000;
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam",
  year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" });

function localTime(now: number) {
  function wall(at: number) {
    const parts = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts["year"]!, parts["month"]! - 1, parts["day"]!, parts["hour"]!);
  }
  const today = Math.floor(wall(now) / day) * day;
  // Amsterdam changes offset before either boundary. Sample the offset on the requested date.
  function boundary(offset: number, hours: number) {
    const local = today + offset * day + hours * hour;
    const sample = Math.floor(local / hour) * hour;
    return local - (wall(sample) - sample);
  }
  const opens = boundary(0, 8);
  const closes = boundary(0, 22);
  const cutoff = opens + hour / 2;
  const at = now < cutoff ? boundary(-1, 8.5) : cutoff;
  const nextAt = now < cutoff ? cutoff : boundary(1, 8.5);
  return { at, nextAt, quiet: now < opens || now >= closes, change: now < opens ? opens : now < closes ? closes : boundary(1, 8) };
}

async function briefing({ tx, now }: ReviewContext, { epoch, scope }: Source, decisions: CorrelationItem[],
  { at, nextAt }: ReturnType<typeof localTime>) {
  const prior = await tx.all<{ id: string; revision: number; epoch: number; firstAt: number }>("SELECT * FROM briefing");
  const current = new Map(decisions.filter(({ decision }) => decision.priority === "routine" &&
    decision.account === scope.account && decision.expiresAt > now).map(item => [item.id, item.revision]));
  const items: Digest["items"] = [];
  for (const row of prior) {
    if (row.epoch !== epoch || current.get(row.id) !== row.revision) {
      await tx.run("DELETE FROM briefing WHERE id=?", [row.id]);
      continue;
    }
    if (row.firstAt <= at) items.push({ id: row.id, revision: row.revision });
    current.delete(row.id);
  }
  for (const [id, revision] of current) {
    const firstAt = now === at && !prior.length ? at : nextAt;
    await tx.run("INSERT INTO briefing VALUES(?,?,?,?)", [id, revision, epoch, firstAt]);
    if (firstAt === at) items.push({ id, revision });
  }
  return { at, nextAt, items };
}

export type RecordState = { notice: Notice; holder?: string; lease?: number };

export async function cancelUpcoming(ctx: ReviewContext, source: Source, ref: string) {
  const { tx, now } = ctx;
  const rows = await tx.all<{ snapshot: string; revision: number }>(`SELECT r.snapshot,r.revision
    FROM reminders r JOIN follow_ups f USING(revision) JOIN evidence e USING(revision)
    WHERE r.removeAt IS NULL AND f.eligible>?3 AND r.epoch=?4 AND ${authorized("e")}`,
  [now, now, now, source.epoch]);
  for (const row of rows) {
    const { notice } = JSON.parse(row.snapshot) as RecordState;
    if (notice.ref !== ref || notice.from <= now) continue;
    ctx.validUntil = Math.min(ctx.validUntil ?? Infinity, notice.from);
    await tx.run("DELETE FROM follow_ups WHERE revision=?", [row.revision]);
    return true;
  }
  return false;
}

async function archiveDelivery({ tx, now }: ReviewContext, notice: Notice, epoch: number) {
  if (notice.attemptedAt === undefined) return;
  const state = notice.state === "attempted" || notice.state === "received" ? "uncertain" : notice.state;
  const past: Notice = { ...notice, state, historyOnly: true };
  await tx.run("INSERT INTO reminder_history VALUES(?,?,?,?)",
    [notice.revision, epoch, JSON.stringify(past), now + 30 * day]);
}

async function deliveryHistory({ tx, now }: ReviewContext, source: Source, revoked: boolean, notices: Notice[]) {
  if (revoked) {
    await tx.run("DELETE FROM reminder_history");
    return Infinity;
  }
  await tx.run("DELETE FROM reminder_history WHERE removeAt<=? OR epoch<>?", [now, source.epoch]);
  const rows = await tx.all<{ snapshot: string; removeAt: number }>(
    "SELECT snapshot,removeAt FROM reminder_history ORDER BY removeAt DESC,rowid DESC");
  if (source.state === "active") {
    for (const row of rows) notices.push(JSON.parse(row.snapshot) as Notice);
  }
  return rows.at(-1)?.removeAt ?? Infinity;
}

type Row = { snapshot: string; epoch: number; revision: number; removeAt: number | null;
  eligible: number | null; cutoff: number | null; subject: string | null };

export function advanceNotice(ctx: Pick<ReviewContext, "now" | "validUntil">, stored: RecordState, request: Delivery,
  deadline: number, holder: string) {
  const { notice } = stored;
  const { now } = ctx;
  if (request.ref !== notice.ref || typeof request.client !== "string" || !/^[A-Za-z0-9_-]{32,}$/.test(request.client) ||
    !["denied","granted","default","unavailable"].includes(request.permission)) return;
  if (notice.state === "queued" && request.step === "attempt") {
    stored.holder = holder;
    stored.lease = Math.min(now + 15000, deadline);
    notice.attemptedAt = now;
    notice.state = "attempted";
  } else {
    if (stored.holder !== holder || !stored.lease || stored.lease <= now) return;
    if (notice.state === "attempted" && request.step === "receive") {
      notice.receivedAt = now;
      notice.state = "received";
    } else if (notice.state === "received" && request.step === "present") {
      ctx.validUntil = Math.min(ctx.validUntil ?? Infinity, stored.lease);
      notice.presentedAt = now;
      notice.state = "presented";
      stored.lease = deadline;
    } else if (notice.state === "presented" && request.step === "acknowledge") {
      notice.acknowledgedAt = now;
      notice.state = "acknowledged";
      delete stored.holder;
    } else return;
  }
  notice.permission = request.permission;
  return Math.min(stored.lease, deadline) - now;
}

export async function attention(ctx: ReviewContext, source: Source, input: Input): Promise<Result> {
  const { now, tx } = ctx;
  requireValid(!!ctx.scope && identity(ctx.scope) === identity(source.scope) && integer(source.epoch) &&
    integer(now) && Number.isFinite(new Date(now).getTime()) && now < (ctx.validUntil ?? Infinity));
  const local = localTime(now);
  requireValid(integer(local.nextAt) && integer(local.change));
  const visible = source.state === "active";
  const enabled = visible && input.state === "active";
  const revoked = visible ? input.state === "off" : source.state !== "paused";
  const result: Result = { notices: [], accepted: false, nextAt: null };
  let next = Infinity;
  const digest = await briefing(ctx, source, enabled ? input.decisions : [], local);
  if (digest.items.length) result.digest = digest;
  if (enabled && input.decisions.some(item => item.decision.priority === "routine")) next = digest.nextAt;
  const reminders = new Map(input.rows.filter(row => row.followUp.kind === "reminder").map(row => [row.revision, row]));
  await tx.run("DELETE FROM reminders WHERE removeAt<=?", [now]);
  const rows = await tx.all<Row>(`SELECT r.*,f.eligible,f.cutoff,
    CASE WHEN ${authorized("e")} THEN e.subject END AS subject
    FROM reminders r JOIN evidence e USING(revision) LEFT JOIN follow_ups f USING(revision)
    ORDER BY r.revision`, [now, now, now]);
  for (const row of rows) {
    const stored: RecordState = JSON.parse(row.snapshot);
    const { revision, eligible } = row;
    let { notice } = stored;
    let removeAt = row.removeAt;
    const current = !revoked && row.epoch === source.epoch && row.subject !== null && eligible !== null && eligible >= notice.from &&
      eligible < notice.until && row.cutoff === notice.until;
    if (removeAt === null && current && eligible > notice.from) {
      await archiveDelivery(ctx, notice, row.epoch);
      notice = windowFor(ctx, source.epoch, revision, eligible, notice.until);
      stored.notice = notice;
      delete stored.holder;
      delete stored.lease;
    }
    const item = reminders.get(revision);
    const surfaced = item?.id === notice.id && item.followUp.until === notice.until &&
      item.followUp.account === source.scope.account;
    const due = now >= notice.from;
    const suspended = input.suspended?.has(revision);
    if (removeAt === null) {
      if (now >= notice.until) {
        if (notice.state === "attempted" || notice.state === "received") notice.state = "uncertain";
        if (notice.state === "queued" || notice.state === "suppressed") notice.state = "expired";
        removeAt = notice.until + 30 * day;
      } else if (!current || (enabled && !suspended && due && input.check && !surfaced)) {
        notice.state = "withdrawn";
        removeAt = now + 30 * day;
      } else {
        const allowed = enabled && !suspended && due && surfaced && !local.quiet;
        next = Math.min(next, notice.until);
        if (enabled && !due) next = Math.min(next, notice.from);
        if (notice.state === "queued" || notice.state === "suppressed") {
          notice.state = !enabled || suspended || (due && !allowed) ? "suppressed" : "queued";
          if (enabled && due) next = Math.min(next, local.change);
        }
        if (stored.lease && (!allowed || now >= stored.lease)) {
          if (notice.state === "attempted" || notice.state === "received") notice.state = "uncertain";
          delete stored.holder;
          delete stored.lease;
        }
        if (allowed && input.delivery) {
          const duration = advanceNotice(ctx, stored, input.delivery, Math.min(notice.until, local.change, ctx.validUntil ?? Infinity),
            fingerprint(ctx.key, "notice-client", input.delivery.client));
          if (duration !== undefined) {
            result.validFor = duration;
            result.accepted = true;
          }
        }
        if (stored.lease) next = Math.min(next, stored.lease);
      }
    }
    if (removeAt !== null) {
      if (row.eligible !== null) await tx.run("DELETE FROM follow_ups WHERE revision=?", [revision]);
      delete stored.holder;
      delete stored.lease;
      if (removeAt <= now) {
        await tx.run("DELETE FROM reminders WHERE revision=?", [revision]);
        continue;
      }
      next = Math.min(next, removeAt);
    }
    const snapshot = JSON.stringify(stored);
    if (snapshot !== row.snapshot || removeAt !== row.removeAt) {
      await tx.run("UPDATE reminders SET snapshot=?,removeAt=? WHERE revision=?", [snapshot, removeAt, revision]);
    }
    if (!visible) continue;
    if (!due && current && removeAt === null) {
      result.notices.push({ ...notice, title: row.subject!, account: source.scope.account });
    } else if (row.subject && row.epoch === source.epoch && (notice.state === "expired" || notice.state === "uncertain")) {
      result.notices.push({ ...notice, historyLabel: row.subject });
    } else result.notices.push(notice);
  }
  next = Math.min(next, await deliveryHistory(ctx, source, revoked, result.notices));
  if (Number.isFinite(next)) {
    result.nextAt = next;
    ctx.validUntil = Math.min(ctx.validUntil ?? Infinity, next);
  }
  return result;
}
