import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import { updateJsonFile } from "../infra/fs.ts";
import type { HarnessTask } from "../types.ts";
import type { HistoryEvent, HistoryEventStore } from "./review-inbox.ts";
import {
  operationalHistoryFingerprint,
  readOperationalHistorySegment,
  syncOperationalHistoryIndex,
  withOperationalHistorySegments,
  OperationalHistoryIndexStaleError
} from "./history-index.ts";
import { nativeHistoryEnabled, queryHistoryNative } from "./history-native.ts";

const EVENTS_PATH = "data/state/history-events.json";
const OUTBOX_PATH = "data/state/operational-history-outbox.json";
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_SEGMENTS_PER_QUERY = 16;

export interface OperationalHistoryEvent extends HistoryEvent {
  action: string;
  outcome: string;
  targetId?: string;
  targetTitle?: string;
}

export interface OperationalHistoryInput {
  id?: string;
  eventTime: string;
  actor?: string;
  action: string;
  outcome: string;
  summary: string;
  taskId?: string;
  taskTitle?: string;
  projectId?: string | undefined;
  runId?: string;
  targetId?: string;
  targetTitle?: string;
}

interface PendingTaskEvent {
  event: OperationalHistoryEvent;
  expectedTaskHash: string;
}

interface OperationalOutbox {
  version: 1;
  events: PendingTaskEvent[];
}

export interface OperationalHistoryPage {
  entries: OperationalHistoryEvent[];
  pageSize: number;
  nextCursor: string | null;
}

export interface OperationalHistoryFilters {
  q?: string;
  taskId?: string;
  projectId?: string;
  runId?: string;
  actor?: string;
  action?: string;
  from?: string;
  to?: string;
}

function actorName(actor: string | undefined): string {
  const value = actor?.trim();
  return value && value.length <= 100 ? value : "unknown";
}

function eventFromInput(input: OperationalHistoryInput, task?: HarnessTask): OperationalHistoryEvent {
  const summary = input.summary.trim().slice(0, 500);
  const projectId = input.projectId ?? task?.projectId;
  if (!summary) throw new Error("History summaries must not be empty.");
  return {
    id: input.id ?? randomUUID(),
    eventTime: input.eventTime,
    actor: actorName(input.actor),
    action: input.action,
    outcome: input.outcome,
    summary,
    taskId: input.taskId ?? task?.id ?? "",
    taskTitle: input.taskTitle ?? task?.title ?? "",
    ...(projectId ? { projectId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.targetId ? { targetId: input.targetId } : {}),
    ...(input.targetTitle ? { targetTitle: input.targetTitle } : {})
  };
}

function compareEvents(a: HistoryEvent, b: HistoryEvent): number {
  return b.eventTime.localeCompare(a.eventTime) || b.id.localeCompare(a.id);
}

function taskHash(task: HarnessTask): string {
  return createHash("sha256").update(JSON.stringify(task)).digest("hex");
}

function encodeCursor(event: { eventTime: string; id: string }): string {
  return Buffer.from(JSON.stringify({ eventTime: event.eventTime, id: event.id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): { eventTime: string; id: string } | undefined {
  if (!cursor) return undefined;
  if (cursor.length > 1024) throw new Error("Invalid history cursor.");
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { eventTime?: unknown; id?: unknown };
    if (typeof value.eventTime !== "string" || typeof value.id !== "string") throw new Error();
    return { eventTime: value.eventTime, id: value.id };
  } catch {
    throw new Error("Invalid history cursor.");
  }
}

/** Queue an event before its task mutation so a crash can verify it against committed state. */
export async function queueOperationalTaskEvent(
  root: string,
  next: HarnessTask,
  input: OperationalHistoryInput
): Promise<void> {
  const event = eventFromInput(input, next);
  await updateJsonFile<OperationalOutbox>(root, OUTBOX_PATH, { version: 1, events: [] }, (outbox) => {
    if (outbox.events.some(({ event: item }) => item.id === event.id)) return outbox;
    return { version: 1, events: [...outbox.events, { event, expectedTaskHash: taskHash(next) }] };
  });
}

/** Persist only events whose task write reached disk, then clear the replayable outbox. */
export async function flushOperationalTaskEvents(root: string, tasks: HarnessTask[]): Promise<void> {
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const expectedFingerprint = await operationalHistoryFingerprint(root);
  let committedEvents: HistoryEvent[] = [];
  await updateJsonFile<OperationalOutbox>(root, OUTBOX_PATH, { version: 1, events: [] }, async (outbox) => {
    if (!outbox.events.length) return outbox;
    const committed = outbox.events.filter(({ event, expectedTaskHash }) => {
      const task = taskById.get(event.taskId);
      return task !== undefined && taskHash(task) === expectedTaskHash;
    }).map(({ event }) => event);
    committedEvents = committed;
    if (committed.length) {
      await updateJsonFile<HistoryEventStore>(root, EVENTS_PATH, { version: 1, events: [] }, (store) => {
        const byId = new Map(store.events.map((event) => [event.id, event]));
        for (const event of committed) if (!byId.has(event.id)) byId.set(event.id, event);
        return { version: 1, events: [...byId.values()].sort(compareEvents) };
      });
    }
    return { version: 1, events: [] };
  });
  if (committedEvents.length) await syncOperationalHistoryIndex(root, committedEvents, expectedFingerprint);
}

/** Record a completed non-task transition. Producers pass only allowlisted context, never payloads. */
export async function recordOperationalEvent(root: string, input: OperationalHistoryInput): Promise<OperationalHistoryEvent> {
  const event = eventFromInput(input);
  const expectedFingerprint = await operationalHistoryFingerprint(root);
  await updateJsonFile<HistoryEventStore>(root, EVENTS_PATH, { version: 1, events: [] }, (store) => {
    if (store.events.some((existing) => existing.id === event.id)) return store;
    return { version: 1, events: [...store.events, event].sort(compareEvents) };
  });
  await syncOperationalHistoryIndex(root, [event], expectedFingerprint);
  return event;
}

/** Return a stable, bounded page and retain immutable labels after source deletion. */
export async function listOperationalHistory(
  root: string,
  options: OperationalHistoryFilters & { pageSize?: number; cursor?: string; signal?: AbortSignal } = {}
): Promise<OperationalHistoryPage> {
  const requested = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const pageSize = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(requested))) : DEFAULT_PAGE_SIZE;
  const cursor = decodeCursor(options.cursor);
  const terms = options.q?.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const actor = options.actor?.trim().toLocaleLowerCase();
  const action = options.action?.trim().toLocaleLowerCase();
  let forceRebuild = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await syncOperationalHistoryIndex(root, [], undefined, forceRebuild);
      forceRebuild = false;
      return await withOperationalHistorySegments(root, async (segments) => {
        // The index lock is held here, so the executable reads a stable set of segment files.
        if (nativeHistoryEnabled()) {
          const outcome = await queryHistoryNative({
            root: path.resolve(root),
            segments,
            cursor,
            pageSize,
            maxSegments: MAX_SEGMENTS_PER_QUERY,
            filters: {
              taskId: options.taskId, projectId: options.projectId, runId: options.runId,
              actor, action, from: options.from, to: options.to, terms
            }
          }, { signal: options.signal });
          if (outcome.ok) {
            return {
              entries: outcome.entries as OperationalHistoryEvent[],
              pageSize,
              nextCursor: outcome.next ? encodeCursor(outcome.next) : null
            };
          }
        }
        const entries: HistoryEvent[] = [];
        let lastScanned: HistoryEvent | undefined;
        let segmentsVisited = 0;
        let moreSegments = false;
        for (const segment of segments) {
          if (cursor && (segment.last.eventTime > cursor.eventTime ||
              (segment.last.eventTime === cursor.eventTime && segment.last.id >= cursor.id))) continue;
          if (options.from && segment.first.eventTime < options.from) break;
          if (options.to && segment.last.eventTime > options.to) {
            continue;
          }
          if (segmentsVisited >= MAX_SEGMENTS_PER_QUERY) {
            moreSegments = true;
            break;
          }
          segmentsVisited++;
          const page = await readOperationalHistorySegment(root, segment.file);
          for (const event of page) {
            lastScanned = event;
            if (cursor && (event.eventTime > cursor.eventTime ||
                (event.eventTime === cursor.eventTime && event.id >= cursor.id))) continue;
            if ((options.taskId && event.taskId !== options.taskId) ||
                (options.projectId && event.projectId !== options.projectId) ||
                (options.runId && event.runId !== options.runId) ||
                (actor && !event.actor?.toLocaleLowerCase().includes(actor)) ||
                (action && !event.action?.toLocaleLowerCase().includes(action)) ||
                (options.from && event.eventTime < options.from) ||
                (options.to && event.eventTime > options.to)) continue;
            if (terms.length) {
              const detail = event as OperationalHistoryEvent;
              const searchable = `${event.summary} ${event.taskTitle ?? ""} ${detail.targetTitle ?? ""} ${event.actor ?? ""} ${detail.action ?? ""}`.toLocaleLowerCase();
              if (!terms.every((term) => searchable.includes(term))) continue;
            }
            entries.push(event);
            if (entries.length > pageSize) break;
          }
          if (entries.length > pageSize) break;
        }
        const hasMore = entries.length > pageSize;
        if (hasMore) entries.pop();
        const nextCursor = hasMore && entries.length
          ? encodeCursor(entries.at(-1)!)
          : moreSegments && lastScanned
            ? encodeCursor(lastScanned)
            : null;
        return {
          entries: entries as OperationalHistoryEvent[],
          pageSize,
          nextCursor
        };
      });
    } catch (error) {
      if (!(error instanceof OperationalHistoryIndexStaleError)) throw error;
      forceRebuild = true;
    }
  }
  throw new Error("Operational history changed repeatedly while a page was being read.");
}
