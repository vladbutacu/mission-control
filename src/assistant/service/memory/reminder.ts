import { exact, integer, requireValid } from "../../../memory/engine.ts";
import type { Lease } from "../lifecycle.ts";
import { cadence } from "../review-cadence.ts";
import { correlations, type CorrelationItem } from "./correlations.ts";
import type { FollowUp, ReviewContext } from "./follow-up.ts";
import { fingerprint, identity } from "./keys.ts";

type Reminder = Extract<FollowUp, { kind: "reminder" }>;

export async function planReminder(ctx: ReviewContext, rule: Reminder, due: { from: number; until: number }, lease: Lease) {
  const { source } = ctx;
  if (!ctx.reminders || source?.state !== "active" || identity(source.scope) !== identity(lease.scope) ||
      source.epoch !== lease.epoch) throw Error("Reminder unavailable");
  const checks = (await cadence(ctx, source)).view(null, false);
  requireValid(checks.state === "active" && due.from > ctx.now && due.until <= (checks.expiresAt ?? 0));
  ctx.validUntil = Math.min(ctx.validUntil ?? Infinity, due.from);
  const { anchor } = rule;
  exact(rule, "kind", ...(anchor ? ["anchor"] : []));
  const planned = { eligible: due.from, grant: null };
  if (!anchor) return planned;
  exact(anchor, "id", "revision", "leadMinutes");
  const { id, revision, leadMinutes } = anchor;
  requireValid(integer(leadMinutes) && leadMinutes > 0);
  const fresh = await correlations(ctx, source);
  const decision = fresh.items.find(row => row.id === id && row.revision === revision)?.decision;
  if (!decision || decision.event.allDay) throw Error("Appointment changed or needs a time");
  const { title, start } = decision.event;
  requireValid(Date.parse(start) - leadMinutes * 60000 === due.from &&
    due.until <= Math.min(decision.expiresAt, Date.parse(start)));
  return { ...planned, occasion: { title, start } };
}

// A feed gap changes the visible revision even if the underlying appointment is unchanged.
export async function reconcileAnchors(ctx: ReviewContext, current: CorrelationItem[]) {
  const rows = await ctx.tx.all<{ revision: number; anchor: string; material: string; proposal: string | null }>(
    `SELECT r.revision,r.anchor,r.material,c.proposal FROM reminders r LEFT JOIN correlations c ON c.id=r.anchor
      WHERE r.removeAt IS NULL AND r.anchor IS NOT NULL`);
  const active = new Set(current.map(row => row.id));
  const suspended = new Set<number>();
  for (const { revision, anchor, material, proposal } of rows) {
    if (!proposal || fingerprint(ctx.key, "reminder-decision", proposal) !== material) {
      await ctx.tx.run("DELETE FROM follow_ups WHERE revision=?", [revision]);
    } else if (!active.has(anchor)) suspended.add(revision);
  }
  return suspended;
}
