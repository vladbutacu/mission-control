import type { RunEvent } from "./events.ts";
import { sanitizeUsage } from "./usage-normalize.ts";
import type { NormalizedUsage, UsageMetricKey, UsageReportingMode } from "./usage-types.ts";
import { USAGE_METRIC_KEYS } from "./usage-types.ts";

function emptyUsage(): NormalizedUsage {
  return {};
}

function addMetric(target: NormalizedUsage, key: UsageMetricKey, value: number): void {
  target[key] = (target[key] ?? 0) + value;
}

/** Add every present metric from `source` into `target`. */
export function mergeUsageTotals(target: NormalizedUsage, source: NormalizedUsage): NormalizedUsage {
  const next = { ...target };
  for (const key of USAGE_METRIC_KEYS) {
    const value = source[key];
    if (value !== undefined) addMetric(next, key, value);
  }
  return next;
}

function diffUsage(current: NormalizedUsage, previous: NormalizedUsage): { delta: NormalizedUsage; reset: boolean } {
  const delta: NormalizedUsage = {};
  let reset = false;
  for (const key of USAGE_METRIC_KEYS) {
    const currentValue = current[key];
    if (currentValue === undefined) continue;
    const previousValue = previous[key] ?? 0;
    if (currentValue < previousValue) {
      reset = true;
      delta[key] = currentValue;
      continue;
    }
    const nextValue = currentValue - previousValue;
    if (nextValue > 0) delta[key] = nextValue;
    else if (nextValue === 0 && currentValue === 0 && previousValue === 0) delta[key] = 0;
  }
  return { delta, reset };
}

/** ponytail: kept module-private; foldUsageEvent and aggregateUsageEvents are the only callers. */
function foldUsageEvent(
  totals: NormalizedUsage,
  cumulative: Map<string, NormalizedUsage>,
  event: RunEvent
): NormalizedUsage {
  if (event.type !== "usage") return totals;
  const usage = sanitizeUsage(event.usage);
  if (!usage) return totals;

  const mode: UsageReportingMode = event.usageMode ?? "delta";
  if (mode === "cumulative") {
    const key = event.reviewerRole ?? "main";
    const previous = cumulative.get(key) ?? {};
    const { delta, reset } = diffUsage(usage, previous);
    cumulative.set(key, reset ? usage : { ...previous, ...usage });
    return mergeUsageTotals(totals, delta);
  }
  return mergeUsageTotals(totals, usage);
}

/** Aggregate usage run events for a single run without double-counting cumulative counters. */
export function aggregateUsageEvents(events: RunEvent[]): NormalizedUsage {
  const state = new Map<string, NormalizedUsage>();
  return events.reduce((acc, event) => foldUsageEvent(acc, state, event), emptyUsage());
}

/** Aggregate a run without retaining its event history in memory. */
export async function aggregateUsageEventStream(events: AsyncIterable<RunEvent>): Promise<NormalizedUsage> {
  const state = new Map<string, NormalizedUsage>();
  let totals = emptyUsage();
  for await (const event of events) totals = foldUsageEvent(totals, state, event);
  return totals;
}

export interface TaskUsageRun {
  runId: string;
  usage: NormalizedUsage;
}

export interface TaskUsageMetricTotal {
  value: number | null;
  reportingRuns: number;
  totalRuns: number;
}

export interface TaskUsageReport {
  runs: TaskUsageRun[];
  totals: Record<"inputTokens" | "outputTokens" | "cachedInputTokens", TaskUsageMetricTotal>;
}

/** Combine already-folded run summaries and preserve metric-level coverage. */
export function summarizeTaskUsage(runs: TaskUsageRun[]): TaskUsageReport {
  const keys = ["inputTokens", "outputTokens", "cachedInputTokens"] as const;
  const totals = Object.fromEntries(keys.map((key) => {
    const reportingRuns = runs.filter((run) => run.usage[key] !== undefined).length;
    const value = runs.reduce((sum, run) => sum + (run.usage[key] ?? 0), 0);
    return [key, { value: reportingRuns === 0 ? null : value, reportingRuns, totalRuns: runs.length }];
  })) as TaskUsageReport["totals"];
  return { runs, totals };
}
