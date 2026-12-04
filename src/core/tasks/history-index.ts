import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import path from "node:path";

import { listFileNames, readJsonFile, readJsonFileLocked, readTextFile, updateJsonFileWithCommit, writeJsonFile } from "../infra/fs.ts";
import { containedPath } from "../paths/contained.ts";
import type { HistoryEvent, HistoryEventStore } from "./review-inbox.ts";

const EVENTS_PATH = "data/state/history-events.json";
const INDEX_PATH = "data/state/history-index.json";
const SEGMENT_DIR = "data/state/history-index";
// Version 2 stores code-unit order. Version 1 indexes used localeCompare and rebuild on first read.
const INDEX_VERSION = 2;
const SEGMENT_SIZE = 256;
const HISTORY_FINGERPRINT_MISMATCH = "Operational history changed while its index was being read.";

export class OperationalHistoryIndexStaleError extends Error {
  constructor() { super(HISTORY_FINGERPRINT_MISMATCH); }
}

interface HistoryKey { eventTime: string; id: string }
interface HistorySegment {
  file: string;
  first: HistoryKey;
  last: HistoryKey;
  count: number;
}
interface HistoryIndex {
  version: typeof INDEX_VERSION;
  sourceFingerprint: string;
  segments: HistorySegment[];
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Newest first. Code-unit order, so the sort and the cursor checks agree in every locale. */
export function compareEvents(a: HistoryKey, b: HistoryKey): number {
  return compareText(b.eventTime, a.eventTime) || compareText(b.id, a.id);
}

export function operationalHistoryFingerprint(root: string): Promise<string> {
  const file = containedPath(root, EVENTS_PATH);
  if (!file) throw new Error("History path escaped the repository root.");
  return stat(file).then((info) => `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "missing";
    throw error;
  });
}

function segmentPath(id: string): string {
  return `${SEGMENT_DIR}/${id}.json`;
}

async function saveSegment(root: string, events: HistoryEvent[]): Promise<HistorySegment> {
  const file = segmentPath(randomUUID());
  await writeJsonFile(root, file, { version: 1, events });
  const first = events[0]!;
  const last = events.at(-1)!;
  return {
    file,
    first: { eventTime: first.eventTime, id: first.id },
    last: { eventTime: last.eventTime, id: last.id },
    count: events.length
  };
}

async function rebuild(root: string, sourceFingerprint: string): Promise<HistoryIndex> {
  const store = await readJsonFile<HistoryEventStore>(root, EVENTS_PATH, { version: 1, events: [] });
  const events = [...store.events].sort(compareEvents);
  const segments: HistorySegment[] = [];
  for (let offset = 0; offset < events.length; offset += SEGMENT_SIZE) {
    segments.push(await saveSegment(root, events.slice(offset, offset + SEGMENT_SIZE)));
  }
  return { version: INDEX_VERSION, sourceFingerprint, segments };
}

async function putEvent(root: string, index: HistoryIndex, event: HistoryEvent): Promise<HistoryIndex> {
  let segmentIndex = index.segments.findIndex((segment) => compareEvents(event, segment.first) >= 0 && compareEvents(event, segment.last) <= 0);
  if (segmentIndex < 0) segmentIndex = index.segments.findIndex((segment) => compareEvents(event, segment.last) <= 0);
  if (segmentIndex < 0) segmentIndex = index.segments.length;
  const updated = [...index.segments];
  const target = updated[segmentIndex];
  const current = target
    ? await readOperationalHistorySegment(root, target.file)
    : [];
  const existingIndex = current.findIndex((item) => item.id === event.id);
  if (existingIndex >= 0) current[existingIndex] = event;
  else current.push(event);
  current.sort(compareEvents);
  if (current.length <= SEGMENT_SIZE) {
    const saved = await saveSegment(root, current);
    if (target) updated[segmentIndex] = saved;
    else updated.push(saved);
  } else {
    const middle = Math.ceil(current.length / 2);
    const left = await saveSegment(root, current.slice(0, middle));
    const right = await saveSegment(root, current.slice(middle));
    if (target) updated.splice(segmentIndex, 1, left, right);
    else updated.push(left, right);
  }
  return { ...index, segments: updated };
}

/** Keep the ordered page index recoverable from the canonical history store. */
export async function syncOperationalHistoryIndex(
  root: string,
  additions: HistoryEvent[] = [],
  expectedFingerprint?: string,
  forceRebuild = false
): Promise<void> {
  const currentFingerprint = await operationalHistoryFingerprint(root);
  const existing = await readJsonFile<HistoryIndex>(root, INDEX_PATH, { version: INDEX_VERSION, sourceFingerprint: "", segments: [] });
  if (!forceRebuild && existing.version === INDEX_VERSION && existing.sourceFingerprint === currentFingerprint) return;

  await updateJsonFileWithCommit<HistoryIndex>(root, INDEX_PATH, {
    version: INDEX_VERSION, sourceFingerprint: "", segments: []
  }, async (current) => {
    const matchesCurrent = !forceRebuild && current.version === INDEX_VERSION && current.sourceFingerprint === currentFingerprint;
    const matchesPrevious = expectedFingerprint !== undefined && current.version === INDEX_VERSION && current.sourceFingerprint === expectedFingerprint;
    let index = matchesCurrent || matchesPrevious
      ? current
      : await rebuild(root, currentFingerprint);
    if (matchesPrevious && !matchesCurrent) {
      try {
        for (const event of additions) index = await putEvent(root, index, event);
      } catch (error) {
        if (!(error instanceof OperationalHistoryIndexStaleError)) throw error;
        index = await rebuild(root, currentFingerprint);
      }
    }
    const committedFingerprint = await operationalHistoryFingerprint(root);
    if (committedFingerprint !== currentFingerprint) throw new OperationalHistoryIndexStaleError();
    return { ...index, sourceFingerprint: currentFingerprint };
  }, async (committed) => {
    const keep = new Set(committed.segments.map((segment) => path.posix.basename(segment.file)));
    for (const filename of await listFileNames(root, SEGMENT_DIR)) {
      if (filename.endsWith(".json") && !keep.has(filename)) {
        const target = containedPath(root, `${SEGMENT_DIR}/${filename}`);
        if (target) await rm(target, { force: true });
      }
    }
  });
}

export async function withOperationalHistorySegments<T>(
  root: string,
  operation: (segments: HistorySegment[]) => Promise<T>
): Promise<T> {
  return readJsonFileLocked<HistoryIndex, T>(root, INDEX_PATH, { version: INDEX_VERSION, sourceFingerprint: "", segments: [] }, async (index) => {
    if (index.version !== INDEX_VERSION || index.sourceFingerprint !== await operationalHistoryFingerprint(root)) throw new OperationalHistoryIndexStaleError();
    return operation(index.segments);
  });
}

export async function readOperationalHistorySegment(root: string, file: string): Promise<HistoryEvent[]> {
  const resolved = path.posix.normalize(file);
  if (!resolved.startsWith(`${SEGMENT_DIR}/`)) throw new Error("Invalid operational history segment path.");
  try {
    const raw = await readTextFile(root, resolved);
    if (raw === null) throw new OperationalHistoryIndexStaleError();
    const segment = JSON.parse(raw) as { version?: unknown; events?: unknown };
    if (segment.version !== 1 || !Array.isArray(segment.events)) throw new OperationalHistoryIndexStaleError();
    return segment.events as HistoryEvent[];
  } catch {
    throw new OperationalHistoryIndexStaleError();
  }
}
