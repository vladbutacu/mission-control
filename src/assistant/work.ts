import type { Source } from "./investigate.ts";
import { isDeepStrictEqual } from "node:util";

type Calendar = { id: string; version: number; start: number };
type Move = { target: string; calendarVersion: number; start: number };
type Receipt = Move & { version: number; previous: number; triggerId: string };
type Approval = { approved: boolean; receipt: Receipt };
type Decision = {
  evidence: string[];
  suggestion?: string;
  withdrawal?: string;
  waiting?: { reason: string; due?: number };
};
type Update = Decision & { version: number; triggerId: string; move?: Move };

export type WorkState = Decision & {
  version: number;
  paused: boolean;
  active?: string;
  schedules?: string;
  noteSources?: Source[];
  incomplete?: boolean;
  triggers: string[];
  calendar?: Calendar;
  pending?: Receipt;
  applied?: Receipt;
};

function valid(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function integer(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function checked(state: WorkState) {
  const { version, triggers, evidence, suggestion, waiting, calendar, pending, applied } = state;
  if ((state.noteSources !== undefined && (!Array.isArray(state.noteSources) ||
    !state.noteSources.every(source => ["mail", "calendar", "tasks"].includes(source)))) ||
    (state.schedules !== undefined && !valid(state.schedules)) || !integer(version) || typeof state.paused !== "boolean"
    || !Array.isArray(triggers) || !triggers.every(valid) || new Set(triggers).size !== triggers.length
    || triggers.length > version || !Array.isArray(evidence) || !evidence.every(valid)
    || (state.active !== undefined && (!valid(state.active) || state.active !== triggers.at(-1)
      || state.paused || pending || applied || state.incomplete))
    || (state.incomplete !== undefined && typeof state.incomplete !== "boolean")
    || (state.withdrawal !== undefined && (!valid(state.withdrawal) || suggestion !== undefined))
    || (suggestion !== undefined && !valid(suggestion))
    || (waiting !== undefined && (!valid(waiting.reason) || (waiting.due !== undefined && !integer(waiting.due))))
    || (calendar !== undefined && (!valid(calendar.id) || !integer(calendar.version) || !integer(calendar.start)))) {
    throw Error("invalid work state");
  }
  const receipt = pending ?? applied;
  if (receipt !== undefined && (!calendar || state.paused || (pending && applied)
    || receipt.version !== version || receipt.triggerId !== triggers.at(-1)
    || receipt.target !== calendar.id || !integer(receipt.previous) || !integer(receipt.start)
    || receipt.calendarVersion !== calendar.version || (pending ? receipt.previous : receipt.start) !== calendar.start)) {
    throw Error("invalid calendar receipt");
  }
  for (const value of Object.values(state)) Object.freeze(value);
  return Object.freeze(state);
}

export function createWork(calendar?: Calendar): WorkState {
  return checked({ version: 0, paused: false, triggers: [], evidence: [], ...(calendar && { calendar: { ...calendar } }) });
}

// Only the worker's own snapshot may be restored. Model output never supplies state or consent.
export function serializeWork(state: WorkState) {
  return JSON.stringify(checked(state));
}

export function restoreWork(json: string): WorkState {
  return checked(JSON.parse(json));
}

export function dueWake(state: WorkState, now: number) {
  const due = state.waiting?.due;
  if (!state.paused && !state.active && due !== undefined && now >= due) {
    return { version: state.version, triggerId: `review:${state.version}` };
  }
}

function advance(state: WorkState): WorkState {
  const { version, triggers, calendar } = state;
  return { version: version + 1, paused: false, triggers, evidence: [], ...(state.schedules && { schedules: state.schedules }), ...(calendar && { calendar }) };
}

function claim(state: WorkState, triggerId: string) {
  if (state.paused) throw Error("paused work");
  if (state.triggers.includes(triggerId)) throw Error("duplicate wake");
  if (state.active) throw Error("busy");
  return [...state.triggers, triggerId];
}

function revokeReceipts(next: WorkState) {
  if (next.pending) {
    delete next.noteSources;
    if (!next.waiting) {
      delete next.suggestion;
      next.evidence = [];
    }
  }
  delete next.pending;
  delete next.applied;
}

export function beginWake(state: WorkState, triggerId: string): WorkState {
  const triggers = claim(state, triggerId);
  const next = { ...state, version: state.version + 1, triggers, active: triggerId };
  revokeReceipts(next);
  delete next.incomplete;
  return checked(next);
}

export function finishSchedule(state: WorkState, schedules: string): WorkState {
  if (!state.active) throw Error("no active wake");
  const next = { ...state, version: state.version + 1, schedules };
  delete next.active;
  return checked(next);
}

export function failWake(state: WorkState): WorkState {
  if (!state.active) throw Error("no active wake");
  const next = { ...state, version: state.version + 1, incomplete: true };
  delete next.active;
  if (state.waiting) next.waiting = { reason: state.waiting.reason };
  return checked(next);
}

export function finishWake(state: WorkState, update: Update): WorkState {
  if (!state.active || state.active !== update.triggerId) throw Error("stale wake");
  return decide(state, update, state.triggers);
}

export function updateWork(state: WorkState, update: Update): WorkState {
  return decide(state, update, claim(state, update.triggerId));
}

function decide(state: WorkState, update: Update, triggers: string[]): WorkState {
  if (state.version !== update.version) throw Error("stale wake");
  const { triggerId, evidence, suggestion, waiting, move, withdrawal } = update;
  const next = advance(state);
  next.triggers = triggers;
  if (withdrawal !== undefined) next.withdrawal = withdrawal;
  next.evidence = [...evidence];
  if (waiting) next.waiting = { ...waiting };
  if (suggestion) next.suggestion = suggestion;
  if (move) {
    const calendar = state.calendar;
    if (!calendar || calendar.id !== move.target || calendar.version !== move.calendarVersion
      || !suggestion || !evidence.length || calendar.start === move.start) throw Error("invalid calendar move");
    next.pending = {
      target: calendar.id, calendarVersion: calendar.version, start: move.start,
      previous: calendar.start, version: next.version, triggerId,
    };
  }
  return checked(next);
}

export function pauseWork(state: WorkState, paused: boolean): WorkState {
  if (state.paused === paused) return state;
  if (state.active) return checked({ ...failWake(state), paused });
  const next = { ...state, version: state.version + 1, paused };
  revokeReceipts(next);
  return checked(next);
}

function commit(state: WorkState, approval: Approval, undo: boolean): WorkState {
  const { calendar, pending, applied } = checked(state);
  const receipt = undo ? applied : pending;
  if (!calendar || !receipt || approval.approved !== true || !isDeepStrictEqual(receipt, approval.receipt)) {
    throw Error("missing or stale approval");
  }
  const next = advance(state);
  next.evidence = state.evidence;
  next.calendar = { id: calendar.id, version: calendar.version + 1, start: undo ? receipt.previous : receipt.start };
  if (!undo) next.applied = { ...receipt, version: next.version, calendarVersion: next.calendar.version };
  return checked(next);
}

export function approveMove(state: WorkState, approval: Approval, now: number) {
  if (!integer(now) || (state.pending && state.pending.start <= now)) throw Error("expired calendar move");
  return commit(state, approval, false);
}

export function undoMove(state: WorkState, approval: Approval) {
  return commit(state, approval, true);
}
