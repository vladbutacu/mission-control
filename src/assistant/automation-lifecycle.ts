import { isDeepStrictEqual } from "node:util";
import { localInstant } from "../core/time/local-instant.ts";
import { nextOccurrence } from "../core/time/recurrence.ts";
import type { Transaction } from "../core/storage/transactions.ts";
import type { ManagedRule, RuleChange, RuleOperation, RuleQuote, RuleReference } from "../shared/assistant-lifecycle.ts";
import { uuid } from "../shared/assistant-simulation.ts";
import { automationReply } from "./automation.ts";
import { appendRecord, confirmedEntry, digest, limit, offer, records, reviewWatch, type Entry } from "./automation-grant.ts";
import { catalogStatus } from "./automation-catalog.ts";
import { authorization, cursor, lastRun, ledger } from "./automation-ledger.ts";
import { authorizationDigest, limits, recover } from "./automation-limits.ts";
import type { RunStore } from "./automation-watch.ts";
import type { EngineeringGrant } from "./engineering-source.ts";
import { previewPolicy } from "./inbox-policy.ts";

export type LifecycleContext = {
  root: string;
  owner: string;
  clock: () => number;
  store: RunStore;
  source: EngineeringGrant | null;
};

function label(entry: Entry) {
  return entry.state === "revoked" ? "Permission revoked" : entry.label ?? "Reminder approved";
}

function canUndo(entry: Entry, previous: Entry | undefined, next: number | null, now: number) {
  if (!entry.mode || entry.recovered || previous?.state !== "active") return false;
  if (entry.mode !== (previous.mode ?? "active") || entry.draft.trigger.time !== previous.draft.trigger.time) return true;
  if (!next || next <= now || entry.replacement && entry.replacement.instant <= now) return false;
  const prior = previous.replacement;
  const restored = prior && prior.instant > now ? prior.instant
    : nextOccurrence({ kind: "local", ...previous.draft.trigger }, Math.max(now, prior?.original ?? now));
  return restored !== next;
}

async function current(context: LifecycleContext, tx: Transaction) {
  const { root, owner, source, clock } = context;
  const saved = records(root, owner);
  const entry = saved.history.at(-1);
  if (!entry) return null;
  const watch = reviewWatch(owner, entry);
  const auth = authorization(watch);
  const budget = watch.budget ?? auth;
  const catalog = await catalogStatus(tx, watch);
  const usage = await limits(tx, budget);
  const next = await cursor(tx, watch);
  const last = await lastRun(tx, watch);
  const now = clock();
  const valid = source && source.enrollment === watch.project && source.resource === watch.target &&
    source.generation === watch.generation && source.expiresAt > Date.now() && confirmedEntry(root, owner, source, now);
  const mode = entry.mode ?? "active";
  const state = !valid ? "revoked" : mode === "retired" ? mode :
    catalog.reason ? "attention" : mode === "paused" || catalog.manualPause ? "paused" : usage.pause ? "attention" : "active";
  const previous = saved.history.at(-2);
  const allowed: RuleOperation[] = [];
  if (valid && saved.history.length <= limit - 2) {
    if (state === "active") {
      allowed.push("pause", "retire", "reschedule");
      if (next && next > now && next < watch.expiresAt) allowed.push("next");
    }
    if (state === "attention") {
      if (!catalog.reason) allowed.push("recover");
      allowed.push("retire");
    }
    if (state === "paused") allowed.push("resume", "retire");
    if (state === "retired" && !catalog.reason) allowed.push("restore");
    if (!catalog.reason && !usage.pause && canUndo(entry, previous, next, now)) allowed.push("undo");
  }
  const history = saved.history.filter(row => row.binding === watch.id)
    .map(row => ({ at: row.recordedAt, revision: row.grant.revision, label: label(row) }));
  if (last) {
    history.push({ at: Number(last.occurrence.slice(6)), revision: last.revision,
      label: last.outcome === "waiting" ? "Review waiting" : "Review clear" });
    history.sort((a, b) => a.at - b.at);
  }
  const reason = !last ? "No checks yet." : last.outcome === "waiting"
    ? "The linked ticket was waiting for your review." : "The linked ticket no longer needed review.";
  const item: ManagedRule = {
    id: watch.id, revision: watch.revision, snapshot: digest([saved, source, Boolean(valid), usage, next, last, catalog]),
    title: "Review reminder", state, trigger: entry.draft.trigger,
    nextRun: state === "active" && next && next < watch.expiresAt ? next : null,
    expiresAt: watch.expiresAt, lastChange: label(entry),
    reason: !valid ? "Permission is no longer available." : catalog.reason ??
      (usage.pause ? "Check paused (" + usage.pause + "). " + reason : reason),
    permissions: "Read linked review status and notify you in your private Inbox.", history, allowed,
  };
  return { saved, entry, previous, watch, auth, usage, item, next, now };
}

export async function inspectLifecycle(context: LifecycleContext): Promise<ManagedRule | null> {
  if (!records(context.root, context.owner).history.length) return null;
  return ledger(context.store)(async tx => (await current(context, tx))?.item ?? null);
}

type Current = NonNullable<Awaited<ReturnType<typeof current>>>;

function changeLabel(change: RuleChange) {
  switch (change.operation) {
    case "pause": return "Pause review reminder";
    case "resume": return "Resume review reminder";
    case "recover": return "Clear the pause and resume checks";
    case "retire": return "Retire review reminder";
    case "restore": return "Restore review reminder";
    case "undo": return "Undo the last change";
    case "reschedule": return "Change the recurring check to " + change.time;
    case "next": return "Move only the next check to " + change.time;
  }
}

function replacementFor(current: Current, change: RuleChange, base: Entry) {
  const { entry, watch, now, next } = current;
  if (change.operation === "reschedule") return;
  if (change.operation === "next") {
    if (!next || next <= now) return false;
    const date = (ms: number) => localInstant(new Date(ms).toISOString(), watch.trigger.zone).slice(0, 10);
    const original = entry.replacement?.instant === next && date(entry.replacement.original) === date(next)
      ? entry.replacement.original : next;
    const schedule = { ...watch.trigger, time: change.time };
    let instant = nextOccurrence(schedule, now);
    while (date(instant) < date(original)) instant = nextOccurrence(schedule, instant);
    if (date(original) !== date(instant) || instant === next || instant >= watch.expiresAt) return false;
    return { original, instant };
  }
  const replacement = base.replacement;
  if (!replacement || replacement.original <= now && replacement.instant <= now) return;
  if (replacement.instant > now) return replacement;
  // A moved morning that already elapsed must not run again at its original time.
  return { original: replacement.original, instant: nextOccurrence(watch.trigger, replacement.original) };
}

function propose(context: LifecycleContext, current: Current, reference: RuleReference, change: RuleChange) {
  const { entry, saved, item, now, previous, watch } = current;
  const { operation } = change;
  if (!context.source || !item.allowed.includes(operation) || item.id !== reference.id ||
      item.revision !== reference.revision || item.snapshot !== reference.snapshot) return;
  const timed = operation === "next" || operation === "reschedule";
  if (Object.keys(change).length !== (timed ? 2 : 1) ||
      timed && (typeof change.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(change.time))) return;
  const base = operation === "undo" ? previous : entry;
  if (!base) return;
  const { days, zone } = entry.draft.trigger;
  const time = operation === "reschedule" ? change.time : base.draft.trigger.time;
  if (operation === "reschedule" && time === entry.draft.trigger.time &&
      (!entry.replacement || entry.replacement.instant <= now || entry.replacement.instant === entry.replacement.original)) return;
  const preview = automationReply({ kind: "watch", time, days }, entry.draft.scope, now, zone);
  if (preview.kind !== "preview") return;
  const { draft } = preview;
  const terms = offer(context.root, saved, draft, context.source, now);
  if (!terms.grant || terms.grant.authority !== watch.authority || terms.binding !== watch.id) return;
  const mode = operation === "pause" ? "paused" : operation === "retire" ? "retired"
    : operation === "undo" ? base.mode ?? "active" : "active";
  const replacement = replacementFor(current, change, base);
  if (replacement === false) return;
  const nextRun = mode === "active" && !(current.usage.pause && operation !== "recover")
    ? replacement?.instant ?? terms.nextRun : null;
  if (nextRun && nextRun >= watch.expiresAt) return;
  const summary = changeLabel(change);
  const quote: RuleQuote = { reference: { id: item.id, revision: item.revision, snapshot: item.snapshot },
    change, preparedAt: now, summary, nextRun };
  const update: Omit<Entry, "confirmationId"> = {
    state: "active", mode, recordedAt: now, draft, grant: terms.grant, binding: terms.binding,
    nextRun: terms.nextRun, ...(replacement ? { replacement } : {}),
    ...(operation === "recover"
      ? { recovered: true, label: "Checks resumed after a " + current.usage.pause + " pause. Recovery cannot be undone." }
      : { label: summary }),
  };
  return { quote, update };
}

export async function prepareChange(context: LifecycleContext, reference: RuleReference, change: RuleChange) {
  return ledger(context.store)(async tx => {
    const snapshot = await current(context, tx);
    if (snapshot) return propose(context, snapshot, reference, change)?.quote;
  });
}

export async function applyChange(context: LifecycleContext, quote: RuleQuote, confirmationId: string) {
  if (!uuid(confirmationId) || !Number.isSafeInteger(quote.preparedAt)) return;
  const applied = await ledger(context.store)(async tx => {
    const snapshot = await current(context, tx);
    if (!snapshot) return;
    const { saved, now, usage, watch, auth } = snapshot;
    if (saved.history.some(row => row.confirmationId === confirmationId) ||
        quote.preparedAt > now || now - quote.preparedAt >= previewPolicy.lifetimeMs) return;
    const proposal = propose(context, snapshot, quote.reference, quote.change);
    if (!proposal || !isDeepStrictEqual(proposal.quote, { ...quote, preparedAt: now })) return;
    if (quote.change.operation === "recover" && !await recover(tx, auth, watch, {
      authorizationDigest: authorizationDigest(auth), authority: watch.authority, revision: watch.revision,
      version: usage.version, pause: usage.pause,
    }, now)) return;
    await appendRecord(context.root, saved, { ...proposal.update, confirmationId });
    return true;
  });
  if (applied) return (await inspectLifecycle(context)) ?? undefined;
}
