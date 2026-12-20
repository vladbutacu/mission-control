import { simulatedCalendar, calendarTime, type CalendarEvent } from "./google-calendar.ts";
export type { AgendaEntry } from "./google-calendar.ts";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { exact, requireValid } from "../../memory/engine.ts";
import type { GoogleRequest } from "./google.ts";
import type { Lease } from "./lifecycle.ts";

export type Resource = GoogleRequest["resource"];
export const coverageLifetime = 2 * 5 * 60_000;
type Window = { start: string; end: string };
type Mail = Partial<Window> & { thread: string; received?: string; excerpt?: string };
export type Observation = { id: string; revision: string; observed: string } & (
  | { kind: "message"; change: "upsert"; payload: Mail }
  | { kind: "occurrence"; change: "upsert"; payload: CalendarEvent }
  | { kind: "message" | "occurrence"; change: "delete"; payload: null }
);
type Block = { state: "blocked"; reason: "reset" | "denied" | "invalid" | "unsupported" | "retry"; retryAfterMs?: number };
type Complete = { state: "complete"; checkpoint: string; through: string };
type Result = Block | (Complete & { items: Observation[] }) | { state: "more"; items: Observation[]; nextPage: string };
export type Page = { calendar?: "primary" | "family"; checkpoint?: string; page?: string; delayMs?: number; result: Result };
export type Suggestion = { id: string; revision: string; note: string; title?: string };
export type SyncInput = Lease & { resource: Resource; pages: Page[]; advice: Suggestion[];
  inventory?: { horizon: "full" | "restricted"; start: string; history: Page[] } };
export type SyncResult = Block | (Complete & { count: number });
export type Coverage = { resource: Resource; gap: boolean; through: string | null; count: number };
export type Provenance = Partial<Omit<CalendarEvent, "title">> & { reference: string; resource: Resource; observed: string;
  revision: string; thread?: string; received?: string };

function token(value: string) {
  requireValid(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
}
function instant(value: string) {
  requireValid(typeof value === "string" && value.length === 24 && new Date(value).toISOString() === value);
}
function alias(value: string) {
  requireValid(typeof value === "string" && /^[a-z0-9-]{1,48}$/.test(value));
}
function text(value: string, limit: number) {
  requireValid(typeof value === "string" && !!value.trim() && value.length <= limit &&
    !/[\p{Cc}\p{Cf}]/u.test(value));
}
export function suggestions(input: SyncInput) {
  const advice = new Map<string, Suggestion>();
  requireValid(Array.isArray(input.advice) && input.advice.length <= 640);
  for (const entry of input.advice) {
    exact(entry, "id", "revision", "note", ...(entry.title !== undefined ? ["title"] : []));
    alias(entry.id);
    alias(entry.revision);
    text(entry.note, 512);
    if (entry.title !== undefined) text(entry.title, 100);
    requireValid(!advice.has(entry.id));
    advice.set(entry.id, entry);
  }
  return advice;
}

function validate(item: Observation, resource: Resource) {
  exact(item, "id", "revision", "kind", "change", "observed", "payload");
  alias(item.id);
  alias(item.revision);
  instant(item.observed);
  requireValid(item.kind === (resource === "mailbox" ? "message" : "occurrence"));
  if (item.kind === "message") requireValid(/^(0|[1-9]\d{0,19})$/.test(item.revision));
  if (item.change === "delete") return requireValid(item.payload === null);
  requireValid(item.change === "upsert");
  const p = item.payload;
  if (item.kind === "message") {
    const { payload } = item;
    exact(payload, "thread", ...(payload.start !== undefined ? ["start", "end"] : []),
      ...(payload.received !== undefined ? ["received"] : []), ...(payload.excerpt !== undefined ? ["excerpt"] : []));
    alias(payload.thread);
    if (payload.received !== undefined) {
      instant(payload.received);
      requireValid(payload.received <= item.observed);
    }
    if (payload.excerpt !== undefined) text(payload.excerpt, 320);
    if (payload.start === undefined) return;
  } else {
    const event = item.payload;
    exact(event, "start", "end", "title", "allDay", "timeZone", ...(event.series !== undefined ? ["series", "original"] : []));
    text(event.title, 160);
    requireValid(typeof event.allDay === "boolean" && event.timeZone === "Europe/Amsterdam");
    if (event.series !== undefined) {
      alias(event.series);
      calendarTime(event.original!, event.allDay);
    }
    calendarTime(event.start, event.allDay);
    calendarTime(event.end, event.allDay);
    return requireValid(event.start < event.end);
  }
  instant(p.start!);
  instant(p.end!);
  requireValid(p.start! < p.end!);
}

type ReadRequest = { enrollment: string; generation: number; resource: Resource; limit: number;
  deadlineMs: number; checkpoint?: string; page?: string };
export function transcript(input: SyncInput, enrollment: string) {
  const { resource, pages } = input;
  requireValid(Array.isArray(pages) && pages.length > 0 && pages.length <= 64);
  let index = 0;
  const provider = resource === "mailbox" ? {
    limit: 10, fields: [],
    manifest: { id: "gmail", version: 1, mode: "changes", kinds: ["message"],
      capabilities: ["read", "gmail.readonly"] } as const,
    bind: undefined,
  } : simulatedCalendar(resource);
  async function read(request: ReadRequest, signal: AbortSignal): Promise<Result> {
    signal.throwIfAborted();
    requireValid(request.enrollment === enrollment && request.resource === resource &&
      request.generation === input.scope.generation && request.limit === provider.limit && request.deadlineMs === 1000);
    const frame = pages[index++]!;
    exact(frame, "result", ...provider.fields, ...(request.page ? ["page"] : []), ...(request.checkpoint ? ["checkpoint"] : []),
      ...(frame.delayMs !== undefined ? ["delayMs"] : []));
    provider.bind?.(frame);
    requireValid(frame.page === request.page && frame.checkpoint === request.checkpoint);
    if (frame.delayMs !== undefined) {
      requireValid(Number.isSafeInteger(frame.delayMs) && frame.delayMs >= 0 && frame.delayMs <= 5000);
      await delay(frame.delayMs, undefined, { signal: AbortSignal.any([signal, AbortSignal.timeout(request.deadlineMs)]) });
    }
    const result = frame.result;
    requireValid(Buffer.byteLength(JSON.stringify(result)) <= 16384);
    if (result.state === "blocked") {
      requireValid(["reset", "denied", "invalid", "unsupported", "retry"].includes(result.reason));
      exact(result, "state", "reason", ...(result.retryAfterMs !== undefined ? ["retryAfterMs"] : []));
      if (result.retryAfterMs !== undefined) requireValid(result.reason === "retry" &&
        Number.isSafeInteger(result.retryAfterMs) && result.retryAfterMs > 0 && result.retryAfterMs <= 60000);
      return result;
    }
    requireValid(Array.isArray(result.items) && result.items.length <= request.limit);
    for (const item of result.items) validate(item, resource);
    if (result.state === "more") {
      exact(result, "state", "items", "nextPage");
      token(result.nextPage);
      while (index < pages.length && isDeepStrictEqual(pages[index], frame)) index++;
    } else {
      requireValid(result.state === "complete" && index === pages.length);
      exact(result, "state", "items", "checkpoint", "through");
      token(result.checkpoint);
      instant(result.through);
    }
    return result;
  }
  return { manifest: provider.manifest, limit: provider.limit, read };
}
