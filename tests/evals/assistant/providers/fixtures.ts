import { cursor, invalid, manifest, validRequest } from "./source.ts";
import type { Grant, Item, Provider, Result, Source } from "./source.ts";

const observed = "2026-12-13T07:00:00.000Z";
const delivery = { id: "parcel", threadId: "order", historyId: "101",
  start: "2026-12-14T09:00:00.000Z", end: "2026-12-14T11:00:00.000Z" };
const event = { id: "instance", recurringEventId: "series", etag: "v1",
  originalStartTime: "2026-12-14T08:00:00.000Z",
  start: "2026-12-14T11:30:00+01:00", end: "2026-12-14T12:30:00+01:00",
  timeZone: "Europe/Amsterdam", status: "confirmed" };

function message(row: typeof delivery): Item {
  return { kind: "message", id: row.id, observed, revision: row.historyId, change: "upsert",
    payload: { thread: row.threadId, start: row.start, end: row.end } };
}
function occurrence(row: typeof event): Item {
  const identity = { kind: "occurrence", id: row.id, observed, revision: row.etag } as const;
  if (row.status === "cancelled") return { ...identity, change: "delete", payload: null };
  return { ...identity, change: "upsert", payload: { series: row.recurringEventId,
    original: row.originalStartTime, timeZone: row.timeZone,
    start: new Date(row.start).toISOString(), end: new Date(row.end).toISOString() } };
}

// Frozen provider-side page transcripts. A missing first cursor requests a full rebuild.
function transcript(provider: Provider, checkpoint: string | undefined, rebuilding: boolean, alternate: boolean) {
  const mail = alternate ? { ...delivery, id: "letter" } : delivery;
  const meeting = alternate ? { ...event, id: "visit", start: "2026-12-14T12:00:00+01:00" } : event;
  if (provider === "gmail") {
    if (!checkpoint) return { pages: [[message(mail)], []], final: rebuilding ? "120" : "101" };
    if (checkpoint === "101") return { pages: [[message(mail)], []], final: "110" };
    const messagesDeleted = [{ message: { id: mail.id }, historyId: "130" }];
    return { pages: [[], messagesDeleted.map((row): Item => ({ kind: "message",
      id: row.message.id, revision: row.historyId, observed, change: "delete", payload: null }))], final: "130" };
  }
  const moved = { ...meeting, etag: "v2", start: alternate ? meeting.start : "2026-12-14T11:00:00+01:00" };
  if (!checkpoint) {
    return { pages: [[occurrence(rebuilding ? moved : meeting)], []], final: rebuilding ? "sync3" : "sync1" };
  }
  if (checkpoint === "sync1") return { pages: [[], [occurrence(moved)]], final: "sync2" };
  return { pages: [[], [occurrence({ ...meeting, status: "cancelled", etag: "v4" })]], final: "sync4" };
}

const transitions = { gmail: ["101", "110", "120", "130"], calendar: ["sync1", "sync2", "sync3", "sync4"] };
export type Scenario = { status?: number; rebuilding?: boolean; gap?: boolean; duplicate?: boolean; alternate?: boolean };

export function reader(grant: Grant, provider: Provider, scenario: Scenario = {}): Source {
  const bind = (value: string) => cursor(grant, provider, value);
  return {
    manifest: manifest(provider),
    async read(input, signal): Promise<Result> {
      if (!validRequest(input, grant, provider) || signal.aborted) return invalid;
      const checkpoint = transitions[provider].find(value => bind(value) === input.checkpoint);
      if (input.checkpoint && !checkpoint) return invalid;
      const { pages, final } = transcript(provider, checkpoint, !!scenario.rebuilding, !!scenario.alternate);
      if (scenario.duplicate) pages.splice(1, 0, pages[0]!);
      const token = (index: number) => bind(`page-${checkpoint ?? "full"}-${final}-${index}`);
      const index = input.page ? pages.findIndex((_, i) => i > 0 && token(i) === input.page) : 0;
      const items = pages[index];
      if (!items) return invalid;
      if (scenario.status) {
        if (scenario.status === (provider === "gmail" ? 404 : 410) && checkpoint)
          return { state: "blocked", reason: "reset" };
        if (scenario.status === 403) return { state: "blocked", reason: "denied" };
        if (scenario.status === 429) return { state: "blocked", reason: "retry", retryAfterMs: 2000 };
        return invalid;
      }
      if (index + 1 < pages.length) return { state: "more", items, nextPage: token(index + 1) };
      if (scenario.gap) return { state: "blocked", reason: "unsupported" };
      return { state: "complete", items, checkpoint: bind(final), through: observed };
    },
  };
}
