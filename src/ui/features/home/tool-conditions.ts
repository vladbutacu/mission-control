import { api } from "@ui/data/api.js";
import { isQueueCondition } from "../../../shared/provider-conditions.ts";
import type { ProviderConditionEntry, ProviderConditionSnapshot } from "../../../core/agents/provider-conditions.ts";

/** Fired after the open tool warnings change, so the top bar count and Home stay equal. */
export const TOOL_CONDITIONS_EVENT = "harness:tool-conditions-changed";

let current: ProviderConditionEntry[] = [];
let generation = 0;
let applied = 0;
let started = false;
let stale = false;
export const warningsStale = () => stale;

/** Open warnings that ask something of the operator. Resolved and info-only entries leave the queue. */
export function openToolConditions(): ProviderConditionEntry[] {
  return current;
}

export function fetchWarningPage(cursor: string | null) {
  return api<ProviderConditionSnapshot>(
    "/api/provider-conditions?queue=1&pageSize=100" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")
  );
}

export async function readWarnings(fetchPage: typeof fetchWarningPage) {
  const entries: ProviderConditionEntry[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: ProviderConditionSnapshot | null = await fetchPage(cursor);
    if (!page) throw Error("Provider warnings unavailable.");
    entries.push(...page.entries.filter(isQueueCondition));
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw Error("Repeated warning page.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return entries;
}

async function load(): Promise<void> {
  const request = ++generation;
  try {
    const next = await readWarnings(fetchWarningPage);
    if (request < applied) return;
    applied = request;
    const changed = stale || next.length !== current.length || next.some((entry, i) => {
      const previous = current[i];
      return entry.id !== previous?.id || entry.read !== previous?.read || entry.lastSeenAt !== previous?.lastSeenAt;
    });
    current = next;
    stale = false;
    if (changed) document.dispatchEvent(new Event(TOOL_CONDITIONS_EVENT));
  } catch {
    if (request < applied) return;
    applied = request;
    stale = true;
    current = [...current];
    document.dispatchEvent(new Event(TOOL_CONDITIONS_EVENT));
  }
}

/** Idempotent. Keeps the list fresh from app state updates and explicit refreshes. */
export function startToolConditions(): void {
  if (started) return;
  started = true;
  document.addEventListener("harness:state-applied", () => void load());
  document.addEventListener("harness:provider-condition-refresh", () => void load());
  void load();
}

export async function markConditionRead(id: string): Promise<void> {
  await api("/api/provider-conditions/read", { method: "POST", body: JSON.stringify({ episodeIds: [id] }) });
  document.dispatchEvent(new Event("harness:provider-condition-refresh"));
}

export async function dismissCondition({ id, lastSeenAt }: ProviderConditionEntry): Promise<void> {
  try {
    const result = await api<{ dismissed: boolean }>("/api/provider-conditions/dismiss", {
      method: "POST",
      body: JSON.stringify({ id, lastSeenAt })
    });
    if (!result?.dismissed) throw new Error("Could not dismiss the warning.");
    applied = ++generation;
    current = current.filter((entry) => entry.id !== id || entry.lastSeenAt !== lastSeenAt);
    document.dispatchEvent(new Event(TOOL_CONDITIONS_EVENT));
  } finally {
    document.dispatchEvent(new Event("harness:provider-condition-refresh"));
  }
}
