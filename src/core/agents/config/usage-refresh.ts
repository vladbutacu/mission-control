import { loadAgentConfig } from "./store.ts";
import { clearExpiredRuntimeExhaustion, mergeRefreshedUsageSnapshots } from "./usage-store.ts";
import { classifyProviderFailure } from "../provider-failure.ts";
import {
  observeProviderCondition,
  resolveProviderCondition,
} from "../provider-conditions.ts";
import { type UsageSnapshot, type UsageSnapshots } from "./usage.ts";
import {
  defaultUsageProviderDeps,
  fetchPoolUsage,
  type UsageProviderDeps
} from "./usage-providers.ts";

function safeUsageFailureMessage(toolName: string, reason: string): string {
  switch (reason) {
    case "credits-exhausted": return `${toolName} reports exhausted usage credits.`;
    case "rate-limited": return `${toolName} usage refresh was rate limited.`;
    case "authentication-failed": return `${toolName} usage refresh requires authentication.`;
    case "missing-executable": return `${toolName} command could not be found.`;
    default: return `${toolName} usage refresh failed. Provider details were omitted.`;
  }
}

/**
 * Refresh usage by querying each live provider (codex app-server, Claude
 * oauth/usage). Pools with `usageSource: "none"` contribute nothing — no
 * fabricated data.
 *
 * Live quotas are account-level (the tool's logged-in account), not per model.
 * Fetch once per (source, tool) and store a single tool-scoped snapshot.
 */
export async function refreshUsageSnapshots(
  root: string,
  deps: UsageProviderDeps = defaultUsageProviderDeps
): Promise<UsageSnapshots> {
  const bundle = await loadAgentConfig(root);
  const toolsById = new Map(bundle.tools.map((tool) => [tool.id, tool]));
  const snapshots: UsageSnapshot[] = [];
  const fetchedKeys = new Set<string>();
  const refreshedToolIds = new Set<string>();

  for (const pool of bundle.pools) {
    if (pool.usageSource === "none") continue;
    const tool = toolsById.get(pool.toolId);
    if (!tool || !tool.enabled || !pool.enabled) continue;

    // Account-level sources are shared across a tool's models; fetch once.
    const cacheKey = `${pool.usageSource}:${tool.id}`;
    if (fetchedKeys.has(cacheKey)) continue;
    fetchedKeys.add(cacheKey);
    refreshedToolIds.add(tool.id);

    const result = await fetchPoolUsage(tool, pool, root, deps);
    const evidenceAt = new Date().toISOString();
    if (result) {
      snapshots.push(result);
      if (result.error) {
        const failure = classifyProviderFailure(result.error);
        const reason = failure?.reason ?? "usage-unknown";
        const safeMessage = safeUsageFailureMessage(tool.displayName, reason);
        snapshots[snapshots.length - 1] = { ...result, error: safeMessage };
        if (reason === "credits-exhausted") {
          const resetSeconds = failure?.resetAt ? Math.floor(Date.parse(failure.resetAt) / 1000) : undefined;
          snapshots[snapshots.length - 1] = {
            ...snapshots[snapshots.length - 1]!,
            usedPercent: 100,
            ...(resetSeconds !== undefined && Number.isFinite(resetSeconds) ? { resetsAt: resetSeconds } : {})
          };
        }
        await observeProviderCondition(root, {
          scope: { kind: "tool", toolId: tool.id },
          reason,
          evidenceAt,
          severity: reason === "credits-exhausted" ? "critical" : reason === "usage-unknown" ? "info" : "warning",
          summary: safeMessage,
          affectedStages: [],
          ...(failure?.resetAt ? { resetAt: failure.resetAt } : {}),
          suggestedAction: {
            kind: reason === "missing-executable" ? "probe-tool" : reason === "usage-unknown" ? "open-settings" : "refresh-usage",
            label: reason === "missing-executable" ? "Retry tool probe" : reason === "usage-unknown" ? "Check agent settings" : "Refresh usage"
          }
        });
      } else {
        await resolveProviderCondition(root, { kind: "tool", toolId: tool.id }, "usage-unknown", evidenceAt);
        if (result.usedPercent === 100) {
          await observeProviderCondition(root, {
            scope: { kind: "tool", toolId: tool.id },
            reason: "credits-exhausted",
            evidenceAt,
            severity: "critical",
            summary: `${tool.displayName} provider quota is exhausted.`,
            affectedStages: [],
            ...(result.resetsAt !== undefined ? { resetAt: new Date(result.resetsAt * 1000).toISOString() } : {}),
            suggestedAction: { kind: "refresh-usage", label: "Refresh usage" }
          });
        } else if (result.usedPercent !== undefined && result.usedPercent < 100) {
          await resolveProviderCondition(root, { kind: "tool", toolId: tool.id }, "credits-exhausted", evidenceAt);
        }
      }
    } else {
      await observeProviderCondition(root, {
        scope: { kind: "tool", toolId: tool.id },
        reason: "usage-unknown",
        evidenceAt,
        severity: "info",
        summary: `${tool.displayName} usage is unknown because no subscription quota signal was available.`,
        affectedStages: [],
        suggestedAction: { kind: "open-settings", label: "Check agent settings" }
      });
    }
  }

  await clearExpiredRuntimeExhaustion(root);
  return mergeRefreshedUsageSnapshots(root, snapshots, refreshedToolIds);
}
