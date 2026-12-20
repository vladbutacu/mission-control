import { attention, cancelUpcoming, type Delivery, type Digest, type Notice } from "./memory/attention.ts";
import { reconcileAnchors } from "./memory/reminder.ts";
import { correlations, expireHistory, type Correlation, type CorrelationItem, type DecisionChoice, type DecisionRecord } from "./memory/correlations.ts";
import type { Source } from "./lifecycle.ts";
import { followUps, respondToFollowUp, type FollowItem, type ReviewContext } from "./memory/follow-up.ts";
import { ReviewBoundary, type openMemory } from "./memory/store.ts";
import { cadence } from "./review-cadence.ts";
import { impact } from "./memory/impact.ts";
import { fingerprint } from "./memory/keys.ts";
import { decisionActions, optionsFor, type ReviewedChange, type ReviewImpact, type ReviewState } from "./review-options.ts";
import type { ReviewClock } from "./review-clock.ts";

async function consequences(ctx: ReviewContext, target: number, edit: "abandon" | "forget"): Promise<ReviewImpact> {
  const { result, digest } = await impact(ctx.tx, ctx.key, ctx.now, { action: edit === "abandon" ? "stop" : edit, target });
  const approval = fingerprint(ctx.key, "follow-up-impact", JSON.stringify([
    ctx.slot, ctx.current.epoch, target, edit, result, digest,
  ]));
  return { impact: result, approval };
}

async function inspect(ctx: ReviewContext, source: Source, check: boolean, change?: ReviewedChange, suspended?: Set<number>) {
  const rule = await cadence(ctx, source);
  async function project(run: boolean) {
    const reconcileAfter = run ? rule.check() : undefined;
    const active = rule.status() === "active";
    if (reconcileAfter !== undefined) ctx.reconcileAfter = reconcileAfter;
    const page = await followUps(ctx, source, active ? run ? "check" : "read" : "paused");
    await rule.save(page.examined);
    const schedule = rule.view(page.nextAt, active && page.waiting);
    const items = active ? page.items.map(item => ({ ...item, followUp: {
      ...item.followUp, ref: rule.bind(item.followUp.ref),
    } })) : [];
    return { schedule, items, page };
  }
  const { schedule, page, items } = await project(check);
  let accepted = false;
  if (change) {
    const action = optionsFor(schedule).find(name => name === change.action);
    const resolution = decisionActions.find(name => name === change.action);
    if (action && change.ref === schedule.ref) {
      rule.change(action);
      accepted = true;
    } else if (change.action === "stopReminder" && ctx.reminders && schedule.state !== "off") {
      accepted = await cancelUpcoming(ctx, source, change.ref);
    } else if (resolution && schedule.state === "active") {
      const match = page.items.find(row => rule.bind(row.followUp.ref) === change.ref);
      if (match && !suspended?.has(match.revision)) {
        if (change.approval !== undefined && (resolution === "abandon" || resolution === "forget")) {
          const current = await consequences(ctx, match.revision, resolution);
          if (current.approval !== change.approval) return { schedule, items, accepted: false };
        }
        accepted = await respondToFollowUp(ctx, source, match.followUp.ref, resolution);
      }
    }
    if (accepted) return { ...await project(true), accepted };
  }
  return { schedule, items, accepted };
}

type Confirm = () => Promise<boolean>;
type Intent = { confirm: Confirm } & ({ change: ReviewedChange } | { decision: Correlation | DecisionChoice } | { delivery: Delivery });

async function reviewSource(ctx: ReviewContext, source: Source, check: boolean, combined: boolean, intent?: Intent) {
  const change = intent && "change" in intent ? intent.change : undefined;
  const decision = intent && "decision" in intent ? intent.decision : undefined;
  const held = change && ctx.reminders ? await reconcileAnchors(ctx, (await correlations(ctx, source)).items) : undefined;
  const reviewed = await inspect(ctx, source, check, change, held);
  const page = combined ? await correlations(ctx, source, decision) : undefined;
  const suspended = ctx.reminders && page ? await reconcileAnchors(ctx, page.items) : undefined;
  const alerts = ctx.reminders ? await attention(ctx, source, {
    state: reviewed.schedule.state, check, decisions: page?.items ?? [], rows: reviewed.items,
    ...(suspended && { suspended }),
    ...(intent && "delivery" in intent && { delivery: intent.delivery }),
  }) : undefined;
  const accepted = reviewed.accepted || !!page?.accepted || !!alerts?.accepted;
  if (accepted && (!intent || !await intent.confirm())) throw new ReviewBoundary();
  const live = new Set(alerts?.notices.filter(n => !n.historyOnly && !suspended?.has(n.revision) &&
    n.state !== "withdrawn" && n.state !== "expired").map(n => n.id));
  const items = reviewed.items.filter(item => item.followUp.kind !== "reminder" || live.has(item.id));
  return { schedule: reviewed.schedule, items, page, alerts, accepted };
}

export function reviews(memory: Awaited<ReturnType<typeof openMemory>>, sources: () => Promise<Source[]>, clock?: ReviewClock,
  combined = false, erased?: (scope: Source["scope"]) => void) {
  let next: number | null = null;
  async function scan(check: boolean, intent?: Intent) {
    const items: FollowItem[] = [];
    const notices: Notice[] = [];
    let digest: Digest | undefined;
    let validFor: number | null = null;
    const schedules: ReviewState[] = [];
    const decisions: CorrelationItem[] = [];
    const history: DecisionRecord[] = [];
    const times: number[] = [];
    let accepted = false;
    if (clock) {
      for (const source of await sources()) {
        for (;;) {
          try {
            if (source.state !== "active") {
              if (combined && (source.state === "paused" || source.state === "disconnected")) {
                const expiry = await memory.withReviews(source.scope, async ctx => {
                  const history = await expireHistory(ctx);
                  if (!ctx.reminders) return history;
                  const pending = await attention(ctx, source, { state: "paused", check, decisions: [], rows: [] });
                  return Math.min(history ?? Infinity, pending.nextAt ?? Infinity);
                });
                if (expiry !== null && Number.isFinite(expiry)) times.push(expiry);
              }
              break;
            }
            const result = await memory.withReviews(source.scope, ctx =>
              reviewSource(ctx, source, check, combined, accepted ? undefined : intent));
            if (result.alerts) {
              const alerts = result.alerts;
              if (alerts.digest) digest = alerts.digest;
              notices.push(...alerts.notices);
              if (alerts.nextAt !== null) times.push(alerts.nextAt);
              if (alerts.accepted) validFor = alerts.validFor ?? null;
            }
            if (result.page) {
              decisions.push(...result.page.items);
              history.push(...result.page.history);
              if (result.page.nextAt !== null) times.push(result.page.nextAt);
            }
            if (result.accepted && intent && "change" in intent && intent.change.action === "forget") erased?.(source.scope);
            accepted ||= result.accepted;
            schedules.push(result.schedule);
            items.push(...result.items);
            break;
          } catch (error) {
            // A boundary crossed inside the transaction rolled it back. Refresh only the view.
            if (!(error instanceof ReviewBoundary)) throw error;
            intent = undefined;
          }
        }
      }
    }
    for (const row of schedules) if (row.nextAt !== null) times.push(row.nextAt);
    // A change in one account can span a deadline in another account.
    if (accepted && next !== null && next <= clock!.now()) times.push(next);
    if (check || accepted) next = times.length ? Math.min(...times) : null;
    items.sort((a, b) => a.followUp.dueAt - b.followUp.dueAt || a.id.localeCompare(b.id));
    decisions.sort((a, b) => Number(b.decision.priority === "important") - Number(a.decision.priority === "important")
      || a.decision.expiresAt - b.decision.expiresAt || a.id.localeCompare(b.id));
    return { items, schedules, decisions, history, accepted, notices, digest, validFor };
  }
  async function deliver(delivery: Delivery, confirm: Confirm) {
    if (!combined || !clock || !await confirm()) return null;
    return (await scan(false, { delivery, confirm })).validFor;
  }
  async function decide(decision: Correlation | DecisionChoice, confirm: Confirm) {
    if (!combined || !clock || !await confirm()) return false;
    return (await scan(false, { decision, confirm })).accepted;
  }
  async function preview(ref: string, edit: "abandon" | "forget") {
    if (!clock) return null;
    for (const source of await sources()) {
      if (source.state !== "active") continue;
      const effect = await memory.withReviews(source.scope, async ctx => {
        const { items } = await reviewSource(ctx, source, false, combined);
        const match = items.find(row => row.followUp.ref === ref);
        return match ? consequences(ctx, match.revision, edit) : null;
      });
      if (effect) return effect;
    }
    return null;
  }
  async function adjust(change: ReviewedChange, confirm: () => Promise<boolean>) {
    if (!clock || !await confirm()) return false;
    return (await scan(false, { change, confirm })).accepted;
  }
  async function advance(at: number) {
    if (!clock?.advance?.(at)) return false;
    if (clock.timer) await scan(true);
    return true;
  }
  return {
    adjust, preview, advance, decide, deliver, read: () => scan(false),
    changed: async () => { if (clock) await scan(true); },
    wake: async () => { if (clock?.timer) await scan(true); },
    overdue: () => next !== null && next <= clock!.now(),
    delay: () => clock?.automatic && next !== null ? Math.max(0, next - clock.now()) : null,
  };
}
