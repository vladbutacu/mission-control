import type { ProviderConditionEntry } from "../core/agents/provider-conditions.ts";

export function canDismissCondition(entry: Pick<ProviderConditionEntry, "severity" | "reason" | "scope">): boolean {
  return entry.severity !== "critical" && entry.reason !== "stage-blocked" && entry.scope.kind !== "stage";
}

export function isQueueCondition(entry: Pick<ProviderConditionEntry, "state" | "severity" | "dismissed" | "reason" | "scope">): boolean {
  return entry.state === "open" && entry.severity !== "info" && (!entry.dismissed || !canDismissCondition(entry));
}
