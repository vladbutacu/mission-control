import { api } from "@ui/data/api.js";
import type { ProviderConditionEntry, ProviderConditionSnapshot } from "../../../core/agents/provider-conditions.ts";

/** Fired after the open tool warnings change, so the top bar count and Home stay equal. */
export const TOOL_CONDITIONS_EVENT = "harness:tool-conditions-changed";

let current: ProviderConditionEntry[] = [];
let started = false;

/** Open warnings that ask something of the operator. Resolved and info-only entries leave the queue. */
export function openToolConditions(): ProviderConditionEntry[] {
  return current;
}

export function isQueueCondition(entry: ProviderConditionEntry): boolean {
  return entry.state === "open" && entry.severity !== "info";
}

async function load(): Promise<void> {
  try {
    // shortcut: one page of 100 entries, newest first; older open warnings beyond it are not queued.
    const snapshot = await api<ProviderConditionSnapshot>("/api/provider-conditions?pageSize=100");
    const next = (snapshot?.entries ?? []).filter(isQueueCondition);
    const changed = next.length !== current.length || next.some((entry, i) => entry.id !== current[i]?.id || entry.read !== current[i]?.read);
    current = next;
    if (changed) document.dispatchEvent(new Event(TOOL_CONDITIONS_EVENT));
  } catch {
    // Keep the last known list. The next state update retries.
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
