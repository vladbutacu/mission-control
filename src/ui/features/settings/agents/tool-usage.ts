import type { AgentToolConfig, ModelPoolConfig } from "../../../../core/agents/config/types.ts";
import type { UsageSnapshot, UsageSnapshots } from "../../../../core/agents/config/usage.ts";

export function snapshotKey(toolId: string, modelPoolId?: string): string {
  return modelPoolId ? `${toolId}::${modelPoolId}` : toolId;
}

export function indexSnapshots(usage: UsageSnapshots | undefined): Map<string, UsageSnapshot> {
  const index = new Map<string, UsageSnapshot>();
  for (const snap of usage?.snapshots ?? []) {
    index.set(snapshotKey(snap.toolId, snap.modelPoolId), snap);
  }
  return index;
}

function resetCountdown(resetsAt?: number): string {
  if (!resetsAt) return "";
  const seconds = resetsAt - Math.floor(Date.now() / 1000);
  if (seconds <= 0) return "resetting";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `resets in ${d}d ${h}h`;
  if (h > 0) return `resets in ${h}h ${m}m`;
  return `resets in ${m}m`;
}

/**
 * Resolve the account-level usage snapshot for a tool.
 * Prefer a tool-scoped snap; fall back to any pool-scoped snap (legacy / runtime).
 */
export function toolUsageSnapshot(
  toolId: string,
  pools: ModelPoolConfig[],
  snapshots: Map<string, UsageSnapshot>
): UsageSnapshot | undefined {
  const toolSnap = snapshots.get(snapshotKey(toolId));
  if (toolSnap) return toolSnap;
  for (const pool of pools) {
    const poolSnap = snapshots.get(snapshotKey(toolId, pool.id));
    if (poolSnap) return poolSnap;
  }
  return undefined;
}

/** Live usage text for a tool account: provider percent + reset when available. */
export function toolUsageText(tool: AgentToolConfig, snap?: UsageSnapshot): string {
  if (snap?.error) return `usage error: ${snap.error}`;
  if (snap?.usedPercent !== undefined) {
    const window = snap.windowLabel ? ` ${snap.windowLabel}` : "";
    const reset = resetCountdown(snap.resetsAt);
    return `${Math.round(snap.usedPercent)}% used${window}${reset ? ` · ${reset}` : ""}`;
  }
  if (tool.usage.kind === "unavailable") return "usage unavailable";
  return "no usage yet — refresh";
}
