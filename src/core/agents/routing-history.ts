import { aggregateUsageEventStream } from "../runs/usage-aggregate.ts";
import { streamRunEvents } from "../runs/events.ts";
import { isRunId } from "../tasks/run-id.ts";
import { listAllRuns } from "../tasks/runs.ts";
import type { NormalizedUsage } from "../runs/usage-types.ts";

export type Volume = { input: number; output: number; cached: number; write: number };

function median(numbers: number[]) {
  numbers.sort((a, b) => a - b);
  const mid = Math.floor(numbers.length / 2);
  return (numbers[mid]! + numbers[Math.floor((numbers.length - 1) / 2)]!) / 2;
}

export function workloadMedian(samples: (NormalizedUsage & { agent: string })[]): Volume | undefined {
  const rows = samples.flatMap(({ agent, inputTokens, outputTokens, cachedInputTokens = 0, cacheWriteTokens = 0 }) => {
    if (inputTokens === undefined || outputTokens === undefined ||
      (cachedInputTokens && agent !== "codex" && agent !== "claude")) return [];
    const input = agent === "codex" ? inputTokens - cachedInputTokens : inputTokens;
    return input < 0 ? [] : [{ input, output: outputTokens, cached: cachedInputTokens, write: cacheWriteTokens }];
  });
  if (rows.length < 3) return;
  return { input: median(rows.map(r => r.input)), output: median(rows.map(r => r.output)),
    cached: median(rows.map(r => r.cached)), write: median(rows.map(r => r.write)) };
}

export async function routingHistory(root: string, workflow: string, step: string, complexity: string) {
  const runs = await listAllRuns(root);
  const comparable = runs.filter(r => r.stepId === step && r.metrics?.workflow === workflow &&
    r.metrics.complexity === complexity && r.status === "completed" && isRunId(r.id))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 24);
  const reviews = new Map(runs.filter(r => r.review).map(r => [r.review!.authorId, r.review!.approved]));
  const stats = new Map<string, { latency: number; quality?: number }>();
  for (const run of comparable) {
    const id = run.metrics?.routeIdentity;
    if (!id || stats.has(id)) continue;
    const matching = comparable.filter(r => r.metrics?.routeIdentity === id);
    const times = matching.map(r => Date.parse(r.completedAt ?? "") - Date.parse(r.startedAt)).filter(t => t >= 0);
    const verdicts = matching.filter(r => reviews.has(r.id));
    if (times.length >= 3) stats.set(id, { latency: median(times), ...(verdicts.length >= 3
      ? { quality: verdicts.filter(r => reviews.get(r.id)).length / verdicts.length } : {}) });
  }
  const samples = [];
  for (let i = 0; i < comparable.length; i += 4) {
    samples.push(...await Promise.all(comparable.slice(i, i + 4).map(async r => ({
      agent: r.agent, ...await aggregateUsageEventStream(streamRunEvents(root, r.id)).catch(() => ({}))
    }))));
  }
  return { stats, volume: workloadMedian(samples) };
}
