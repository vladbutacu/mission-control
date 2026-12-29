import type { HarnessRun } from "../types.ts";
import type { NormalizedUsage } from "../runs/usage-types.ts";

export function charge(run: Pick<HarnessRun, "metrics" | "agent">, usage: NormalizedUsage & { costUsd?: number }) {
  if (run.metrics?.billing !== "metered") return null;
  if (usage.costUsd !== undefined) return Number.isFinite(usage.costUsd) && usage.costUsd >= 0 ? usage.costUsd : null;
  const rates = run.metrics.rates;
  const { inputTokens, outputTokens, cachedInputTokens = 0, cacheWriteTokens = 0 } = usage;
  if (!rates || inputTokens === undefined || outputTokens === undefined) return null;
  if ((cachedInputTokens && rates.cached === undefined) || (cacheWriteTokens && rates.write === undefined)) return null;
  if (cachedInputTokens && !["claude", "codex"].includes(run.agent)) return null;
  const fresh = run.agent === "codex" ? inputTokens - cachedInputTokens : inputTokens;
  if (fresh < 0) return null;
  return (fresh * rates.input + outputTokens * rates.output +
    cachedInputTokens * (rates.cached ?? 0) + cacheWriteTokens * (rates.write ?? 0)) / 1e6;
}
