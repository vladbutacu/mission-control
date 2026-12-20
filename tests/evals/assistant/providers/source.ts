import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const queries = {
  gmail: { resource: "mailbox", scope: "gmail.readonly", includeSpamTrash: false },
  calendar: { resource: "primary", scope: "calendar.events.readonly", singleEvents: true,
    showDeleted: true, timeZone: "Europe/Amsterdam" },
} as const;
export type Provider = keyof typeof queries;
export type Grant = { enrollment: string; generation: number };
export type ReadRequest = Grant & {
  resource: string; checkpoint?: string; page?: string; limit: number; deadlineMs: number;
};
type Window = { start: string; end: string };
export type Item = { id: string; revision: string; observed: string } & (
  | { kind: "message"; change: "upsert"; payload: Window & { thread: string } }
  | { kind: "occurrence"; change: "upsert"; payload: Window & {
    series: string; original: string; timeZone: string } }
  | { kind: "message" | "occurrence"; change: "delete"; payload: null }
);
type Block = { state: "blocked"; reason: "reset" | "denied" | "retry" | "unsupported" | "invalid";
  retryAfterMs?: number };
export type Result =
  | { state: "more"; items: Item[]; nextPage: string }
  | { state: "complete"; items: Item[]; checkpoint: string; through: string }
  | Block;
export interface Source {
  manifest: ReturnType<typeof manifest>;
  read(request: ReadRequest, signal: AbortSignal): Promise<Result>;
}
export function manifest(id: Provider) {
  return { id, version: 1, kinds: [id === "gmail" ? "message" : "occurrence"],
    mode: "changes", capabilities: ["read", queries[id].scope] } as const;
}

export function cursor(grant: Grant, provider: Provider, value: string) {
  return createHash("sha256").update(JSON.stringify([grant.enrollment, grant.generation,
    provider, queries[provider], value])).digest("hex");
}

export function request(grant: Grant, provider: Provider, checkpoint?: string, page?: string): ReadRequest {
  return { ...grant, resource: queries[provider].resource, limit: 2, deadlineMs: 1000,
    ...(checkpoint && { checkpoint }), ...(page && { page }) };
}

export const invalid = { state: "blocked", reason: "invalid" } as const;
export function validRequest(input: ReadRequest, grant: Grant, provider: Provider) {
  return !!input && [input.page, input.checkpoint].every(token => token === undefined ||
    (typeof token === "string" && /^[a-f0-9]{64}$/.test(token))) &&
    isDeepStrictEqual(input, request(grant, provider, input.checkpoint, input.page));
}

function keys(value: object, names: string) {
  return Object.keys(value).sort().join(" ") === names;
}
function instant(value: string) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
function alias(value: string) {
  return typeof value === "string" && /^[a-z0-9-]{1,48}$/.test(value);
}
function validItem(item: Item, provider: Provider) {
  if (!item || !keys(item, "change id kind observed payload revision") ||
    item.kind !== manifest(provider).kinds[0] || !alias(item.id) || !alias(item.revision) ||
    !instant(item.observed)) return false;
  if (item.change === "delete") return item.payload === null;
  if (item.change !== "upsert" || !item.payload || !instant(item.payload.start) ||
    !instant(item.payload.end) || item.payload.start >= item.payload.end) return false;
  return item.kind === "message"
    ? keys(item.payload, "end start thread") && alias(item.payload.thread)
    : keys(item.payload, "end original series start timeZone") && alias(item.payload.series) &&
      instant(item.payload.original) && item.payload.timeZone === queries.calendar.timeZone;
}

export function checked(result: Result, provider: Provider, input: ReadRequest): Result {
  if (!result || Buffer.byteLength(JSON.stringify(result)) > 4096) return invalid;
  if (result.state === "blocked") {
    if (result.reason === "retry" && keys(result, "reason retryAfterMs state") &&
      Number.isSafeInteger(result.retryAfterMs) && result.retryAfterMs! > 0 &&
      result.retryAfterMs! <= 60000) return result;
    return keys(result, "reason state") && ["reset", "invalid", "denied", "unsupported"].includes(result.reason)
      ? result : invalid;
  }
  if (!Array.isArray(result.items) || result.items.length > input.limit ||
    !Array.from(result.items).every(item => validItem(item, provider))) return invalid;
  if (result.state === "more" && keys(result, "items nextPage state") &&
    typeof result.nextPage === "string" && /^[a-f0-9]{64}$/.test(result.nextPage)) return result;
  if (result.state === "complete" && keys(result, "checkpoint items state through") &&
    typeof result.checkpoint === "string" && /^[a-f0-9]{64}$/.test(result.checkpoint) &&
    instant(result.through) && result.items.every(item => item.observed <= result.through)) return result;
  return invalid;
}
