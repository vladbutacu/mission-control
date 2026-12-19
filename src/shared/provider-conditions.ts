import type { ProviderConditionEntry } from "../core/agents/provider-conditions.ts";

export function isQueueCondition(entry: Pick<ProviderConditionEntry, "state" | "severity" | "dismissed">): boolean {
  return entry.state === "open" && entry.severity !== "info" && !entry.dismissed;
}
