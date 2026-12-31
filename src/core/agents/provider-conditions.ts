import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { canDismissCondition, isQueueCondition } from "../../shared/provider-conditions.ts";
import { readJsonFile, updateJsonFile } from "../infra/fs.ts";
import { redactSecrets } from "../inventory/redact.ts";
import type { ModelPoolId, ToolId } from "../types.ts";

const CONDITIONS_PATH = "data/state/provider-conditions.json";
const READS_PATH = "data/state/history-reads.json";
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_RETAINED_EPISODES = 1000;

export type ProviderConditionReason =
  | "credits-exhausted"
  | "rate-limited"
  | "authentication-failed"
  | "missing-executable"
  | "execution-mode-unsupported"
  | "usage-unknown"
  | "preferred-tool-skipped"
  | "stage-blocked";

export type ProviderConditionSeverity = "info" | "warning" | "critical";
export type ProviderConditionState = "open" | "resolved";

export interface ProviderConditionScope {
  kind: "tool" | "pool" | "stage";
  toolId: ToolId;
  modelPoolId?: ModelPoolId;
  taskId?: string;
  stageId?: string;
}

export type ProviderConditionActionKind =
  | "refresh-usage"
  | "probe-tool"
  | "open-settings"
  | "open-task"
  | "inspect-alternatives"
  | "retry-stage"
  | "disable-tool"
  | "enable-tool"
  | "clear-pin";

export interface ProviderConditionAction {
  kind: ProviderConditionActionKind;
  label: string;
}

export interface ProviderConditionObservation {
  scope: ProviderConditionScope;
  reason: ProviderConditionReason;
  evidenceAt: string;
  severity: ProviderConditionSeverity;
  summary: string;
  affectedStages: string[];
  suggestedAction: ProviderConditionAction;
  taskTitle?: string;
  runId?: string;
  resetAt?: string;
  alternatives?: Array<{ toolId: ToolId; modelPoolId?: ModelPoolId }>;
}

export interface ProviderConditionEntry extends ProviderConditionObservation {
  id: string;
  state: ProviderConditionState;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt?: string;
  dismissed?: boolean;
  read: boolean;
}

interface StoredProviderCondition extends Omit<ProviderConditionEntry, "read"> {
  conditionKey: string;
}

interface ProviderConditionStore {
  version: 1;
  episodes: StoredProviderCondition[];
}

interface ProviderConditionReadStore {
  version: 1;
  readAtByEventId: Record<string, string>;
}

export interface ProviderConditionSnapshot {
  entries: ProviderConditionEntry[];
  unreadCount: number;
  totalCount: number;
  pageSize: number;
  nextCursor: string | null;
}

export async function hasQueuedProviderConditionsReadOnly(root: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(path.join(root, CONDITIONS_PATH), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const store: unknown = JSON.parse(text);
  if (!store || typeof store !== "object" || !("version" in store) || store.version !== 1 ||
      !("episodes" in store) || !Array.isArray(store.episodes)) throw new Error("Invalid provider condition store");
  for (const entry of store.episodes) {
    if (!entry || typeof entry !== "object" || !["open", "resolved"].includes(entry.state) ||
        !["info", "warning", "critical"].includes(entry.severity) || typeof entry.reason !== "string" ||
        !entry.scope || typeof entry.scope !== "object" || !["tool", "pool", "stage"].includes(entry.scope.kind) ||
        (entry.dismissed !== undefined && typeof entry.dismissed !== "boolean")) {
      throw new Error("Invalid provider condition episode");
    }
  }
  return store.episodes.some(isQueueCondition);
}

function conditionKey(scope: ProviderConditionScope, reason: ProviderConditionReason): string {
  const taskScope = scope.kind === "stage";
  return JSON.stringify([
    scope.kind,
    scope.toolId,
    scope.modelPoolId ?? "",
    taskScope ? scope.taskId ?? "" : "",
    taskScope ? scope.stageId ?? "" : "",
    reason
  ]);
}

function sanitizeObservation(observation: ProviderConditionObservation): ProviderConditionObservation {
  return {
    ...observation,
    summary: redactSecrets(observation.summary).replace(/[\r\n\t]+/g, " ").trim().slice(0, 500),
    affectedStages: [...new Set(observation.affectedStages.map((stage) => stage.trim()).filter(Boolean))].slice(0, 50),
    ...(observation.alternatives
      ? { alternatives: observation.alternatives.slice(0, 20).map((route) => ({ ...route })) }
      : {})
  };
}

function compareEntries(a: StoredProviderCondition, b: StoredProviderCondition): number {
  return b.lastSeenAt.localeCompare(a.lastSeenAt) || b.id.localeCompare(a.id);
}

function trimEpisodes(episodes: StoredProviderCondition[]): StoredProviderCondition[] {
  if (episodes.length <= MAX_RETAINED_EPISODES) return episodes;
  const open = episodes.filter((episode) => episode.state === "open");
  const resolved = episodes.filter((episode) => episode.state === "resolved").sort(compareEntries);
  return [...open, ...resolved.slice(0, Math.max(0, MAX_RETAINED_EPISODES - open.length))].sort(compareEntries);
}

function encodeCursor(entry: StoredProviderCondition): string {
  return Buffer.from(JSON.stringify({ lastSeenAt: entry.lastSeenAt, id: entry.id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): { lastSeenAt: string; id: string } | undefined {
  if (!cursor) return undefined;
  if (cursor.length > 1024) throw new Error("Invalid provider condition cursor.");
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { lastSeenAt?: unknown; id?: unknown };
    if (typeof value.lastSeenAt !== "string" || typeof value.id !== "string") throw new Error();
    return { lastSeenAt: value.lastSeenAt, id: value.id };
  } catch {
    throw new Error("Invalid provider condition cursor.");
  }
}

function isAfterCursor(entry: StoredProviderCondition, cursor: { lastSeenAt: string; id: string }): boolean {
  return entry.lastSeenAt < cursor.lastSeenAt || (entry.lastSeenAt === cursor.lastSeenAt && entry.id < cursor.id);
}

/** Merge repeated evidence into the open episode, or create a fresh episode after recovery. */
export async function observeProviderCondition(
  root: string,
  input: ProviderConditionObservation
): Promise<ProviderConditionEntry> {
  const observation = sanitizeObservation(input);
  if (!observation.summary) throw new Error("Provider condition summaries must not be empty.");
  if (!Number.isFinite(Date.parse(observation.evidenceAt))) throw new Error("Provider condition evidence time must be valid.");
  const key = conditionKey(observation.scope, observation.reason);
  let resultEntry: StoredProviderCondition | undefined;
  const nextStore = await updateJsonFile<ProviderConditionStore>(
    root,
    CONDITIONS_PATH,
    { version: 1, episodes: [] },
    (store) => {
      const current = store.episodes.find((episode) => episode.conditionKey === key && episode.state === "open");
      const latest = store.episodes.filter((episode) => episode.conditionKey === key).sort(compareEntries)[0];
      if (current && current.lastSeenAt > observation.evidenceAt) {
        resultEntry = current;
        return store;
      }
      if (!current && latest?.state === "resolved" && latest.lastSeenAt >= observation.evidenceAt) {
        resultEntry = latest;
        return store;
      }
      const episode: StoredProviderCondition = current
        ? {
            ...current,
            ...observation,
            id: current.id,
            conditionKey: key,
            firstSeenAt: current.firstSeenAt,
            lastSeenAt: observation.evidenceAt,
            state: "open"
          }
        : {
            ...observation,
            id: randomUUID(),
            conditionKey: key,
            firstSeenAt: observation.evidenceAt,
            lastSeenAt: observation.evidenceAt,
            state: "open"
          };
      const episodes = current
        ? store.episodes.map((item) => item.id === current.id ? episode : item)
        : [...store.episodes, episode];
      resultEntry = episode;
      return { version: 1, episodes: trimEpisodes(episodes) };
    }
  );
  const entry = resultEntry ?? nextStore.episodes.find((episode) => episode.conditionKey === key && episode.state === "open");
  if (!entry) throw new Error("Provider condition write did not produce an open episode.");
  return { ...entry, read: false };
}

/** Resolve the current episode only when callers have fresh recovery evidence. */
export async function resolveProviderCondition(
  root: string,
  scope: ProviderConditionScope,
  reason: ProviderConditionReason,
  evidenceAt: string
): Promise<boolean> {
  const key = conditionKey(scope, reason);
  if (!Number.isFinite(Date.parse(evidenceAt))) throw new Error("Provider recovery time must be valid.");
  let resolved = false;
  await updateJsonFile<ProviderConditionStore>(root, CONDITIONS_PATH, { version: 1, episodes: [] }, (store) => ({
    version: 1,
    episodes: store.episodes.map((episode) => {
      if (episode.conditionKey !== key || episode.state !== "open" || episode.lastSeenAt > evidenceAt) return episode;
      resolved = true;
      return { ...episode, state: "resolved", resolvedAt: evidenceAt, lastSeenAt: evidenceAt };
    })
  }));
  return resolved;
}

async function resolveMatching(
  root: string,
  matches: (episode: StoredProviderCondition) => boolean,
  evidenceAt: string
): Promise<number> {
  let resolved = 0;
  await updateJsonFile<ProviderConditionStore>(root, CONDITIONS_PATH, { version: 1, episodes: [] }, (store) => ({
    version: 1,
    episodes: store.episodes.map((episode) => {
      if (episode.state !== "open" || !matches(episode)) return episode;
      resolved += 1;
      const lastSeenAt = episode.lastSeenAt > evidenceAt ? episode.lastSeenAt : evidenceAt;
      return { ...episode, state: "resolved", resolvedAt: evidenceAt, lastSeenAt };
    })
  }));
  return resolved;
}

export function resolveProviderConditionsForTool(
  root: string,
  toolId: ToolId,
  evidenceAt = new Date().toISOString(),
  reasons?: ProviderConditionReason[]
): Promise<number> {
  return resolveMatching(root, episode => episode.lastSeenAt <= evidenceAt && episode.scope.toolId === toolId && episode.reason !== "stage-blocked" &&
    (!reasons || reasons.includes(episode.reason)), evidenceAt);
}

/** A deleted task can never run the stage that would clear its warning. */
export async function reconcileTaskConditions(root: string): Promise<void> {
  const store = await readJsonFile<ProviderConditionStore>(root, CONDITIONS_PATH, { version: 1, episodes: [] });
  const stages = store.episodes.filter(e => e.state === "open" && e.scope.kind === "stage" && e.scope.taskId);
  if (!stages.length) return;
  const tasks = await readJsonFile<{ id: string }[] | null>(root, "data/state/tasks.json", null);
  if (!Array.isArray(tasks) || !tasks.every(task => typeof task?.id === "string")) return;
  const present = new Set(tasks.map(task => task.id));
  const orphaned = new Set(stages.filter(e => !present.has(e.scope.taskId!)).map(e => e.id));
  if (orphaned.size) await resolveMatching(root, e => orphaned.has(e.id), new Date().toISOString());
}

/** Dismissal only affects attention. Routing still uses the open condition until recovery. */
export async function setConditionDismissal(root: string, id: string, lastSeenAt: string, value: boolean): Promise<boolean> {
  let changed = false;
  await updateJsonFile<ProviderConditionStore>(root, CONDITIONS_PATH, { version: 1, episodes: [] }, store => {
    const episode = store.episodes.find(e => e.id === id && e.state === "open" && e.lastSeenAt === lastSeenAt);
    if (episode && (!value || canDismissCondition(episode))) {
      episode.dismissed = value;
      changed = true;
    }
    return store;
  });
  return changed;
}

/** Return a bounded, newest-first page of provider condition episodes. */
export async function listProviderConditions(
  root: string,
  options: { pageSize?: number; cursor?: string; queue?: boolean; dismissed?: boolean } = {}
): Promise<ProviderConditionSnapshot> {
  const requested = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const pageSize = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(requested))) : DEFAULT_PAGE_SIZE;
  const [store, reads] = await Promise.all([
    readJsonFile<ProviderConditionStore>(root, CONDITIONS_PATH, { version: 1, episodes: [] }),
    readJsonFile<ProviderConditionReadStore>(root, READS_PATH, { version: 1, readAtByEventId: {} })
  ]);
  const episodes = (options.dismissed ? store.episodes.filter(e => e.state === "open" && e.dismissed && canDismissCondition(e)) : options.queue ? store.episodes.filter(isQueueCondition) : store.episodes).sort(compareEntries);
  const cursor = decodeCursor(options.cursor);
  const cursorIndex = cursor ? episodes.findIndex((entry) => entry.id === cursor.id && entry.lastSeenAt === cursor.lastSeenAt) : -1;
  const afterMissingCursor = cursor ? episodes.findIndex((entry) => isAfterCursor(entry, cursor)) : -1;
  const start = cursor ? (cursorIndex >= 0 ? cursorIndex + 1 : afterMissingCursor >= 0 ? afterMissingCursor : episodes.length) : 0;
  const pageStart = Math.max(0, start);
  const page = episodes.slice(pageStart, pageStart + pageSize);
  const hasMore = pageStart + page.length < episodes.length;
  return {
    entries: page.map((entry) => ({ ...entry, read: Boolean(reads.readAtByEventId[entry.id]) })),
    unreadCount: episodes.filter(entry => (!entry.dismissed || !canDismissCondition(entry)) && !reads.readAtByEventId[entry.id]).length,
    totalCount: episodes.length,
    pageSize,
    nextCursor: hasMore && page.length ? encodeCursor(page.at(-1)!) : null
  };
}

/** Tools with an open, tool-wide authentication failure must not be auto-routed. */
export async function unavailableToolsForRouting(root: string): Promise<Set<ToolId>> {
  const store = await readJsonFile<ProviderConditionStore>(root, CONDITIONS_PATH, { version: 1, episodes: [] });
  return new Set(store.episodes
    .filter((entry) => entry.state === "open" && entry.reason === "authentication-failed" && entry.scope.kind === "tool")
    .map((entry) => entry.scope.toolId));
}

export async function markProviderConditionsRead(root: string, episodeIds: string[]): Promise<number> {
  const store = await readJsonFile<ProviderConditionStore>(root, CONDITIONS_PATH, { version: 1, episodes: [] });
  const knownIds = new Set(store.episodes.map((episode) => episode.id));
  const timestamp = new Date().toISOString();
  let marked = 0;
  await updateJsonFile<ProviderConditionReadStore>(root, READS_PATH, { version: 1, readAtByEventId: {} }, (current) => {
    const readAtByEventId = { ...current.readAtByEventId };
    for (const id of new Set(episodeIds)) {
      if (!knownIds.has(id) || readAtByEventId[id]) continue;
      readAtByEventId[id] = timestamp;
      marked += 1;
    }
    return { version: 1, readAtByEventId };
  });
  return marked;
}
