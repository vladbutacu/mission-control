import { randomUUID } from "node:crypto";
import { inboxReviewGrant, SchedulePlugin, type ScheduleGrant } from "../schedule.ts";
import { checkPurpose, validCheckTitle, nextCheckAfterEdit, validCheckMinutes, wouldRequireRenewal } from "./routine-time.ts";
import type { PersonalRoutine, RoutineEdit, RoutineProposal } from "./contract.ts";
import type { Offer } from "./decisions.ts";
import type { PersonalSpace } from "./store.ts";
import { tool } from "./tools.ts";

export type Routine = { text?: string; renewal?: true; lastRun?: number; ref: string; plugin: string; grant: ScheduleGrant; history: PersonalRoutine["history"] };

function load(row: Routine, now: number) {
  return new SchedulePlugin(row.grant.owner, () => now, () => row.grant, row.plugin);
}

function describe(row: Routine, now: number): PersonalRoutine {
  const plugin = load(row, now);
  const rule = plugin.list()[0]!;
  if (rule.status === "removed") throw Error("Inactive rule");
  const runs = plugin.receipts();
  const lastRun = runs.at(-1)?.at ?? row.lastRun;
  return { ref: row.ref, text: row.text ?? rule.purpose, minutes: rule.intervalMinutes, next: rule.nextRun,
    expires: row.grant.expiresAt, state: rule.status, history: row.history,
    ...(lastRun !== undefined && { lastRun }),
    ...(rule.status === "paused" && (row.renewal || now + rule.intervalMinutes * 60_000 >= row.grant.expiresAt ||
      runs.length >= row.grant.runBudget) && { renewal: true }) };
}

export function inventory(space?: PersonalSpace, now = Date.now()): PersonalRoutine[] {
  return (space?.routines ?? []).map(row => describe(row, now));
}

export function planRoutine(minutes: number, previous?: PersonalRoutine, renew = false, title = previous?.text ?? checkPurpose): RoutineProposal {
  if (!validCheckTitle(title)) throw Error("Invalid title");
  const ref = randomUUID();
  const at = Date.now();
  const base = { kind: "routine" as const, ref, text: title.trim(), minutes };
  const prior = previous && { minutes: previous.minutes, state: previous.state };
  if (previous && !renew) {
    const next = nextCheckAfterEdit(previous, minutes, at);
    if ((previous.minutes === minutes && previous.text === base.text) || wouldRequireRenewal(previous, minutes, at) ||
        (previous.state === "active" && (next === null || previous.next! <= at))) {
      throw Error("Unavailable interval");
    }
    return { ...base, next, expires: previous.expires, replace: previous.ref,
      prior: { ...prior!, next: previous.next, ...(previous.text !== base.text && { text: previous.text }) } };
  }
  const grant = inboxReviewGrant(ref, 1, minutes, at);
  return { ...base, next: at + minutes * 60_000, expires: grant.expiresAt,
    ...(previous && { renew: true, replace: previous.ref, prior: prior! }) };
}

export function routineTool(offer: Offer, routines: PersonalRoutine[]) {
  return tool("propose_recurring_check",
    "Offer or revise a recurring count of current Sam Inbox decisions and open follow-ups, in Schedule only. No provider actions, alerts, scripts or other operations.",
    { operation: "Only review-private-inbox", minutes: "Interval in minutes, 5 to 1440",
      title: "Optional display title. Omit to keep the current title.",
      replace: "To revise a check, use its current ref. Omit for a new check." }, ["operation", "minutes"], async args => {
      const minutes = Number(args["minutes"]);
      const replace = args["replace"];
      const prior = routines.find(row => row.ref === replace);
      if (args["operation"] !== "review-private-inbox" || !validCheckMinutes(minutes) ||
          (replace !== undefined && !prior) || routines.some(r => r.minutes === minutes && r !== prior)) throw Error("Unsupported check");
      const title = args["title"];
      if (title !== undefined && !validCheckTitle(title)) throw Error("Invalid title");
      offer(planRoutine(minutes, prior, false, title));
      return { status: "Awaiting confirmation. No changes applied." };
    });
}

export function editRoutine(space: PersonalSpace | undefined, ref: string, input: RoutineEdit, now: number) {
  const routines = space?.routines;
  const row = routines?.find(item => item.ref === ref);
  if (!row || !routines || !validCheckMinutes(input.minutes) ||
      (input.text !== undefined && !validCheckTitle(input.text)) ||
      routines.some(item => item !== row && item.grant.minMinutes === input.minutes)) return false;
  const before = describe(row, now);
  const text = input.text?.trim() ?? before.text;
  const reschedule = input.minutes !== before.minutes;
  if ((!reschedule && text === before.text) || wouldRequireRenewal(before, input.minutes, now) || before.next !== input.previousNext || (before.next !== null && before.next <= now) ||
      (before.state === "active" && input.next === null) ||
      nextCheckAfterEdit(before, input.minutes, now) !== input.next) return false;
  if (reschedule) {
    const grant = { ...row.grant, minMinutes: input.minutes };
    const plugin = new SchedulePlugin(grant.owner, () => now, () => grant, row.plugin);
    const rule = plugin.list()[0]!;
    try { plugin.editInterval(rule.id, rule.revision, input.minutes, input.next); }
    catch { return false; }
    row.grant = grant;
    row.plugin = plugin.snapshot();
  }
  row.ref = randomUUID();
  row.text = text;
  if (before.renewal) row.renewal = true;
  const description = text === before.text ? "Changed to every " + input.minutes + " minutes" :
    "Renamed from “" + before.text + "”" + (reschedule ? " · Every " + input.minutes + " minutes" : "");
  row.history.unshift({ at: now, description });
  return true;
}

export function saveRoutine(space: PersonalSpace, draft: RoutineProposal, now: number) {
  if (!validCheckTitle(draft.text)) return false;
  if (draft.replace && !draft.renew) {
    if (draft.prior?.next === undefined) return false;
    return editRoutine(space, draft.replace, { text: draft.text, minutes: draft.minutes, next: draft.next, previousNext: draft.prior.next }, now);
  }
  const routines = space.routines ??= [];
  const previous = routines.find(row => row.ref === draft.replace);
  const prior = previous && describe(previous, now);
  if (!validCheckMinutes(draft.minutes) || draft.next === null || now >= draft.next ||
      (draft.renew && (!prior?.renewal || prior.minutes !== draft.minutes)) || (!previous && routines.length >= 20) ||
      routines.some(row => row !== previous && row.grant.minMinutes === draft.minutes)) return false;
  const start = draft.next - draft.minutes * 60_000;
  const grant = inboxReviewGrant(draft.ref, 1, draft.minutes, start);
  const plugin = new SchedulePlugin(draft.ref, () => start, () => grant);
  const rule = plugin.create(draft.ref, { purpose: checkPurpose, intervalMinutes: draft.minutes });
  if (rule.nextRun !== draft.next || grant.expiresAt !== draft.expires) return false;
  const history = previous?.history ?? [];
  history.unshift({ at: now, description: (previous ? "Renewed" : "Confirmed") + " every " + draft.minutes + " minutes" });
  const row = { ref: randomUUID(), text: draft.text.trim(), plugin: plugin.snapshot(), grant, history,
    ...(prior?.lastRun !== undefined && { lastRun: prior.lastRun }) };
  if (previous) routines[routines.indexOf(previous)] = row;
  else routines.push(row);
  return true;
}

export function controlRoutine(space: PersonalSpace | undefined, ref: string, op: "pause" | "resume" | "remove-routine", at: number) {
  const list = space?.routines;
  const row = list?.find(row => row.ref === ref);
  if (!row || !list || (op === "resume" && row.renewal)) return false;
  const plugin = load(row, at);
  const rule = plugin.list()[0]!;
  try {
    plugin.control(rule.id, rule.revision, op === "remove-routine" ? "remove" : op);
  } catch { return false; }
  if (op === "remove-routine") list.splice(list.indexOf(row), 1);
  else {
    row.history.unshift({ at, description: op === "pause" ? "Paused" : "Resumed" });
    row.ref = randomUUID();
    row.plugin = plugin.snapshot();
  }
  return true;
}

export function runReviews(space: PersonalSpace, now: number, inbox: number | undefined) {
  let next = Infinity;
  for (const row of space.routines ?? []) {
    const plugin = load(row, now);
    const before = plugin.list()[0]!;
    if (before.status !== "active") continue;
    const [receipt] = plugin.tick();
    if (receipt) {
      const open = space.records.filter(r => r.kind === "follow-up" && !r.completed && !r.review).length;
      const count = inbox === undefined ? "Inbox unavailable" : inbox + " in Inbox";
      row.history.unshift({ at: now, description: count + " · " + open + " open follow-ups" });
    }
    const rule = plugin.list()[0]!;
    if (rule.status === "paused") {
      row.ref = randomUUID();
      row.history.unshift({ at: now, description: "Paused at the approval limit" });
    }
    if (rule.nextRun) next = Math.min(next, rule.nextRun);
    row.plugin = plugin.snapshot();
  }
  return next;
}
