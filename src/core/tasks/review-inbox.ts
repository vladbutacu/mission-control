import { readJsonFile, readJsonFileLocked, updateJsonFile } from "../infra/fs.ts";
import type { HarnessTask } from "../types.ts";
import { operationalHistoryFingerprint, syncOperationalHistoryIndex } from "./history-index.ts";
import {
  reviewRequestsForTask,
  type HistoryEventIdentity,
  type ReviewInboxKind,
  type ReviewRequestIdentity
} from "./review-identity.ts";

const EVENTS_PATH = "data/state/history-events.json";
const READS_PATH = "data/state/history-reads.json";
const OUTBOX_PATH = "data/state/history-events-outbox.json";
const TASKS_PATH = "data/state/tasks.json";
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

export type { HistoryEventIdentity, ReviewInboxKind, ReviewRequestIdentity } from "./review-identity.ts";

export interface HistoryEvent extends HistoryEventIdentity {
  action: string;
  outcome: string;
  resolvedAt?: string;
}

export interface ReviewInboxEvent extends HistoryEvent {
  kind: ReviewInboxKind;
  action: "review_requested";
  outcome: "pending" | "resolved";
}

export interface ReviewInboxEntry extends ReviewInboxEvent {
  read: boolean;
  taskExists: boolean;
}

export interface ReviewInboxSnapshot {
  entries: ReviewInboxEntry[];
  unreadCount: number;
  totalCount: number;
  pageSize: number;
  nextCursor: string | null;
}

export interface HistoryEventStore {
  version: 1;
  events: HistoryEvent[];
}

interface ReviewReadStore {
  version: 1;
  readAtByEventId: Record<string, string>;
}

interface ReviewTransition {
  previous: ReviewRequestIdentity[];
  next: ReviewRequestIdentity[];
  changedAt: string;
}

interface ReviewOutbox {
  version: 1;
  transitions: ReviewTransition[];
}

function eventFromRequest(
  request: ReviewRequestIdentity,
  outcome: ReviewInboxEvent["outcome"],
  resolvedAt?: string
): ReviewInboxEvent {
  return {
    ...request,
    action: "review_requested",
    outcome,
    ...(resolvedAt ? { resolvedAt } : {})
  };
}

function isReviewInboxEvent(event: HistoryEvent): event is ReviewInboxEvent {
  return "kind" in event && event.action === "review_requested" &&
    (event.kind === "plan" || event.kind === "forge" || event.kind === "artifact") &&
    (event.outcome === "pending" || event.outcome === "resolved");
}

/** Queue task transitions before task persistence so a crash can be reconciled. */
export async function queueReviewTaskTransition(
  root: string,
  previous: HarnessTask | undefined,
  next: HarnessTask | undefined
): Promise<void> {
  const before = previous ? reviewRequestsForTask(previous) : [];
  const after = next ? reviewRequestsForTask(next) : [];
  if (before.length === 0 && after.length === 0) return;
  const transition: ReviewTransition = {
    previous: before,
    next: after,
    changedAt: next?.updatedAt ?? new Date().toISOString()
  };
  await updateJsonFile<ReviewOutbox>(root, OUTBOX_PATH, { version: 1, transitions: [] }, (outbox) => ({
    version: 1,
    transitions: [...outbox.transitions, transition]
  }));
}

/** Archive queued transitions against committed task state, then clear the outbox. */
export async function flushReviewTaskTransitions(root: string, tasks: HarnessTask[]): Promise<void> {
  const activeByTask = new Map(tasks.map((task) => [task.id, new Set(reviewRequestsForTask(task).map((request) => request.id))]));
  let indexedEvents: HistoryEvent[] = [];
  await updateJsonFile<ReviewOutbox>(root, OUTBOX_PATH, { version: 1, transitions: [] }, async (outbox) => {
    if (outbox.transitions.length === 0) return outbox;
    const activeIds = new Set([...activeByTask.values()].flatMap((ids) => [...ids]));
    const expectedFingerprint = await operationalHistoryFingerprint(root);
    await updateJsonFile<HistoryEventStore>(root, EVENTS_PATH, { version: 1, events: [] }, (store) => {
      const byId = new Map<string, HistoryEvent>(store.events.map((event) => [event.id, event]));
      const touched = new Map<string, HistoryEvent>();
      const observedBefore = new Set(outbox.transitions.flatMap((transition) => transition.previous.map((item) => item.id)));
      const put = (request: ReviewRequestIdentity, isActive: boolean, changedAt: string) => {
        const existing = byId.get(request.id);
        if (existing && !isReviewInboxEvent(existing)) return;
        if (!existing) {
          if (isActive || observedBefore.has(request.id)) {
            const event = eventFromRequest(request, isActive ? "pending" : "resolved", isActive ? undefined : changedAt);
            byId.set(request.id, event);
            touched.set(event.id, event);
          }
          return;
        }
        if (existing.outcome === "resolved" || isActive) return;
        const event = { ...existing, outcome: "resolved", resolvedAt: changedAt };
        byId.set(request.id, event);
        touched.set(event.id, event);
      };

      for (const transition of outbox.transitions) {
        for (const request of transition.previous) {
          put(request, activeIds.has(request.id), transition.changedAt);
        }
        for (const request of transition.next) {
          if (activeIds.has(request.id)) put(request, true, transition.changedAt);
        }
      }
      indexedEvents = [...touched.values()];
      return { version: 1, events: [...byId.values()].sort(compareHistoryEvents) };
    });
    if (indexedEvents.length) await syncOperationalHistoryIndex(root, indexedEvents, expectedFingerprint);
    return { version: 1, transitions: [] };
  });
}

function encodeCursor(event: ReviewInboxEvent): string {
  return Buffer.from(JSON.stringify({ eventTime: event.eventTime, id: event.id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): { eventTime: string; id: string } | undefined {
  if (!cursor) return undefined;
  if (cursor.length > 1024) throw new Error("Invalid review inbox cursor.");
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { eventTime?: unknown; id?: unknown };
    if (typeof value.eventTime !== "string" || typeof value.id !== "string") throw new Error("Invalid review inbox cursor.");
    return { eventTime: value.eventTime, id: value.id };
  } catch {
    throw new Error("Invalid review inbox cursor.");
  }
}

function compareEvents(a: ReviewInboxEvent, b: ReviewInboxEvent): number {
  return b.eventTime.localeCompare(a.eventTime) || b.id.localeCompare(a.id);
}

function compareHistoryEvents(a: HistoryEvent, b: HistoryEvent): number {
  return b.eventTime.localeCompare(a.eventTime) || b.id.localeCompare(a.id);
}

function comesAfterCursor(event: ReviewInboxEvent, cursor: { eventTime: string; id: string }): boolean {
  return event.eventTime < cursor.eventTime || (event.eventTime === cursor.eventTime && event.id < cursor.id);
}

/** Backfill outstanding legacy requests and return one bounded, newest-first page. */
export async function listReviewInbox(
  root: string,
  options: { pageSize?: number; cursor?: string } = {}
): Promise<ReviewInboxSnapshot> {
  const taskIds = await readJsonFileLocked(root, TASKS_PATH, [] as HarnessTask[], async (tasks) => {
    const requests = tasks.flatMap(reviewRequestsForTask);
    if (requests.length) {
      const known = await readJsonFile<HistoryEventStore>(root, EVENTS_PATH, { version: 1, events: [] });
      const knownIds = new Set(known.events.filter(isReviewInboxEvent).map((event) => event.id));
      const outbox = await readJsonFile<ReviewOutbox>(root, OUTBOX_PATH, { version: 1, transitions: [] });
      const queuedIds = new Set(outbox.transitions.flatMap((transition) => transition.next.map((item) => item.id)));
      const missing = requests.filter((request) => !knownIds.has(request.id) && !queuedIds.has(request.id));
      if (missing.length) {
        await updateJsonFile<ReviewOutbox>(root, OUTBOX_PATH, { version: 1, transitions: [] }, (current) => {
          const alreadyQueued = new Set(current.transitions.flatMap((transition) => transition.next.map((item) => item.id)));
          const nextMissing = missing.filter((request) => !alreadyQueued.has(request.id));
          return nextMissing.length
            ? { version: 1, transitions: [...current.transitions, ...nextMissing.map((request) => ({ previous: [], next: [request], changedAt: request.eventTime }))] }
            : current;
        });
      }
    }
    await flushReviewTaskTransitions(root, tasks);
    return new Set(tasks.map((task) => task.id));
  });

  const requestedPageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const pageSize = Number.isFinite(requestedPageSize)
    ? Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(requestedPageSize)))
    : DEFAULT_PAGE_SIZE;
  const [store, reads] = await Promise.all([
    readJsonFile<HistoryEventStore>(root, EVENTS_PATH, { version: 1, events: [] }),
    readJsonFile<ReviewReadStore>(root, READS_PATH, { version: 1, readAtByEventId: {} })
  ]);
  const events = store.events.filter(isReviewInboxEvent).sort(compareEvents);
  const cursor = decodeCursor(options.cursor);
  const cursorIndex = cursor ? events.findIndex((event) => event.id === cursor.id && event.eventTime === cursor.eventTime) : -1;
  const start = cursor ? (cursorIndex >= 0 ? cursorIndex + 1 : events.findIndex((event) => comesAfterCursor(event, cursor))) : 0;
  const pageStart = Math.max(0, start);
  const page = events.slice(pageStart, pageStart + pageSize);
  const hasMore = pageStart + page.length < events.length;
  return {
    entries: page.map((event) => ({
      ...event,
      read: Boolean(reads.readAtByEventId[event.id]),
      taskExists: taskIds.has(event.taskId)
    })),
    unreadCount: events.filter((event) => !reads.readAtByEventId[event.id]).length,
    totalCount: events.length,
    pageSize,
    nextCursor: hasMore && page.length ? encodeCursor(page.at(-1)!) : null
  };
}

export async function markReviewInboxRead(root: string, eventIds: string[]): Promise<number> {
  const events = await readJsonFile<HistoryEventStore>(root, EVENTS_PATH, { version: 1, events: [] });
  const knownIds = new Set(events.events.filter(isReviewInboxEvent).map((event) => event.id));
  const timestamp = new Date().toISOString();
  let marked = 0;
  await updateJsonFile<ReviewReadStore>(root, READS_PATH, { version: 1, readAtByEventId: {} }, (current) => {
    const readAtByEventId = { ...current.readAtByEventId };
    for (const id of new Set(eventIds)) {
      if (!knownIds.has(id) || readAtByEventId[id]) continue;
      readAtByEventId[id] = timestamp;
      marked += 1;
    }
    return { version: 1, readAtByEventId };
  });
  return marked;
}
