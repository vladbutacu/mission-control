import type { HarnessRun } from "../types.ts";
import { USAGE_METRIC_KEYS, type NormalizedUsage } from "../runs/usage-types.ts";

type MetricTask = {
  id: string; projectId?: string; resolution?: string; completedAt?: string; workflowRun?: { workflowId: string };
};
type MetricRun = Omit<HarnessRun, "status" | "effort" | "routingDecision"> & {
  status: string; effort?: string;
  routingDecision?: { reason: string; source: string; provider: string; configuredModel?: string; effectiveEffort?: string };
};

export const dimensions = ["project", "model", "harness", "provider", "class", "effort", "complexity", "workflow", "step", "billing", "status"] as const;
export type Dimension = typeof dimensions[number];
export type MetricsQuery = Record<string, string>;
export type Usage = NormalizedUsage & { costUsd?: number };
export type Rates = { input: number; output: number; cached?: number; write?: number };
export type RunMetrics = {
  workflow: string;
  execution?: string;
  routeIdentity?: string;
  complexity?: string;
  billing: string;
  retry: boolean;
  class?: string;
  rates?: Rates;
};

export function validDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().startsWith(value);
}

function describe(run: MetricRun, task?: MetricTask) {
  return {
    project: run.projectId ?? "Unassigned",
    model: run.resolvedIdentity?.resolvedModel || run.routingDecision?.configuredModel || run.modelPoolId || "Unknown",
    harness: run.agent,
    provider: run.resolvedIdentity?.provider ?? run.routingDecision?.provider ?? "unknown",
    class: run.metrics?.class ?? "Unknown",
    effort: run.effort ?? run.routingDecision?.effectiveEffort ?? "Unknown",
    complexity: run.metrics?.complexity ?? "Unknown",
    workflow: run.metrics?.workflow ?? task?.workflowRun?.workflowId ?? "Unknown",
    step: run.stepId ?? "Unknown",
    billing: run.metrics?.billing ?? "unknown",
    status: run.status
  };
}

function charge(run: MetricRun, usage: Usage) {
  if (run.metrics?.billing !== "metered") return null;
  if (usage.costUsd !== undefined) return usage.costUsd;
  const rates = run.metrics.rates;
  const { inputTokens, outputTokens, cachedInputTokens = 0, cacheWriteTokens = 0 } = usage;
  if (!rates || inputTokens === undefined || outputTokens === undefined) return null;
  if ((cachedInputTokens && rates.cached === undefined) || (cacheWriteTokens && rates.write === undefined)) return null;
  // Claude reports uncached input separately. Codex includes the cached portion.
  if (cachedInputTokens && !["claude", "codex"].includes(run.agent)) return null;
  const fresh = run.agent === "codex" ? inputTokens - cachedInputTokens : inputTokens;
  if (fresh < 0) return null;
  return (fresh * rates.input + outputTokens * rates.output +
    cachedInputTokens * (rates.cached ?? 0) + cacheWriteTokens * (rates.write ?? 0)) / 1e6;
}

type Review = { first?: boolean; rework: number; severities: string[]; verdicts: number };

function reviewHistory(runs: MetricRun[]) {
  const authors = new Map(runs.map(run => [run.id, run]));
  const seen = new Set<string>();
  const history = new Map<string, Review>();
  for (const run of runs.filter(r => r.review).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
    const review = run.review!;
    const author = authors.get(review.authorId);
    if (!author || author.taskId !== run.taskId) continue;
    const key = JSON.stringify([run.taskId, author.metrics?.workflow, author.metrics?.execution]);
    const row = history.get(author.id) ?? { rework: 0, severities: [] as string[], verdicts: 0 };
    if (!seen.has(key)) row.first = review.approved;
    seen.add(key);
    row.verdicts++;
    if (!review.approved) row.rework++;
    row.severities.push(...review.severities);
    history.set(author.id, row);
  }
  return history;
}

type Fact = {
  run: MetricRun;
  day: string;
  fields: ReturnType<typeof describe>;
  usage: Usage;
  cost: number | null;
  review: Review | undefined;
};

function summarize(rows: Fact[]) {
  const times: number[] = [];
  const coverage: Record<string, number> = {};
  const counters: NormalizedUsage = {};
  const severity = new Map<string, number>();
  let passed = 0, reviews = 0, rework = 0, findings = 0, workflowRetries = 0, tracked = 0;
  let metered = 0, priced = 0, estimated = 0, spend = 0, included = 0;
  let verdicts = 0, billingKnown = 0;
  let classed = 0, frontier = 0, pinned = 0;
  for (const { run, usage, cost, fields, review } of rows) {
    const duration = Date.parse(run.completedAt ?? "") - Date.parse(run.startedAt);
    if (run.status !== "running" && duration >= 0) times.push(duration);
    if (review?.first !== undefined) {
      reviews++;
      if (review.first) passed++;
    }
    verdicts += review?.verdicts ?? 0;
    if (fields.billing !== "unknown") billingKnown++;
    rework += review?.rework ?? 0;
    for (const level of review?.severities ?? []) {
      findings++;
      severity.set(level, (severity.get(level) ?? 0) + 1);
    }
    if (run.metrics) tracked++;
    if (run.metrics?.retry) workflowRetries++;
    if (fields.billing === "included") included++;
    if (fields.billing === "metered") metered++;
    if (cost !== null) {
      priced++;
      spend += cost;
      if (usage.costUsd === undefined) estimated++;
    }
    if (fields.class !== "Unknown") classed++;
    if (fields.class === "frontier") {
      frontier++;
      if (run.routingDecision?.source === "pin") pinned++;
    }
    for (const key of USAGE_METRIC_KEYS) {
      if (usage[key] === undefined) continue;
      counters[key] = (counters[key] ?? 0) + usage[key];
      coverage[key] = (coverage[key] ?? 0) + 1;
    }
  }
  times.sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  const median = times.length ? (times[mid]! + times[Math.floor((times.length - 1) / 2)]!) / 2 : null;
  return { runs: rows.length, median, billingKnown, verdicts, timed: times.length, passed, reviews, rework, findings,
    severity: Object.fromEntries(severity), workflowRetries, tracked, metered, priced, estimated,
    spend: priced ? spend : null, included, classed, frontier, pinned, ...counters, coverage };
}

export type Summary = ReturnType<typeof summarize>;
const dayMs = 86400000;

export function metricsReport(runs: MetricRun[], tasks: MetricTask[], usage: Map<string, Usage>, query: MetricsQuery) {
  const from = query["from"]!, to = query["to"]!;
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone: query["tz"] ?? "UTC", dateStyle: "short" });
  const byId = new Map(tasks.map(task => [task.id, task]));
  const history = reviewHistory(runs);
  const facts: Fact[] = [];
  const costs = new Map<string, Array<number | null>>();
  for (const run of runs) {
    const counters = usage.get(run.id) ?? {};
    const fields = describe(run, byId.get(run.taskId));
    const cost = charge(run, counters);
    const charges = costs.get(run.taskId) ?? [];
    charges.push(["included", "free"].includes(fields.billing) ? 0 : cost);
    costs.set(run.taskId, charges);
    const start = Date.parse(run.startedAt);
    if (!Number.isFinite(start)) continue;
    facts.push({ run, fields, day: date.format(start), usage: counters, cost, review: history.get(run.id) });
  }
  const options = Object.fromEntries(dimensions.map(key => [key, [...new Set(facts.map(f => f.fields[key]))].sort()]));
  const group = dimensions.find(key => key === query["group"]) ?? "model";
  const selected = facts.filter(f => f.day >= from && f.day <= to &&
    dimensions.every(key => !query[key] || query[key] === f.fields[key]));
  const interval = query["interval"] === "week" ? 7 : 1;
  const buckets: Fact[][] = Array.from({ length: Math.floor((Date.parse(to) - Date.parse(from)) / dayMs / interval) + 1 }, () => []);
  const groups = new Map<string, Fact[]>();
  for (const fact of selected) {
    buckets[Math.floor((Date.parse(fact.day) - Date.parse(from)) / dayMs / interval)]!.push(fact);
    const name = fact.fields[group];
    const list = groups.get(name) ?? [];
    list.push(fact);
    groups.set(name, list);
  }
  const series = buckets.map((rows, i) => ({
    label: new Date(Date.parse(from) + i * interval * dayMs).toISOString().slice(0, 10), ...summarize(rows)
  }));
  const grouped = Array.from(groups, ([label, rows]) => ({ label, ...summarize(rows) }));
  const detail = selected.filter(f => (!query["value"] || f.fields[group] === query["value"]) &&
    (!query["bucket"] || (f.day >= query["bucket"] && Date.parse(f.day) < Date.parse(query["bucket"]) + interval * dayMs)))
    .sort((a, b) => Date.parse(b.run.startedAt) - Date.parse(a.run.startedAt));
  const offset = Number(query["offset"] ?? 0);
  const rows = detail.slice(offset, offset + 25).map(({ run, fields }) => ({
    id: run.id, task: byId.has(run.taskId) ? run.taskId : null, title: run.taskTitle, started: run.startedAt,
    reason: run.routingDecision?.reason, ...fields
  }));
  let completed = 0, covered = 0, amount = 0;
  for (const task of tasks) {
    if (task.resolution !== "completed" || !task.completedAt || !Number.isFinite(Date.parse(task.completedAt))) continue;
    const day = date.format(Date.parse(task.completedAt));
    if (day < from || day > to || (query["project"] && query["project"] !== (task.projectId ?? "Unassigned")) ||
      (query["workflow"] && query["workflow"] !== task.workflowRun?.workflowId)) continue;
    completed++;
    const charges = costs.get(task.id);
    if (!charges?.length || charges.includes(null)) continue;
    covered++;
    for (const value of charges) amount += value!;
  }
  const scoped = dimensions.some(key => key !== "project" && key !== "workflow" && query[key]);
  return { options, group, total: summarize(selected), series, grouped, rows, matches: detail.length, history: runs.length,
    completion: scoped ? null : { completed, covered, average: covered ? amount / covered : null } };
}

export type MetricsReport = ReturnType<typeof metricsReport>;
