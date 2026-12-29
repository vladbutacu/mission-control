import { remediationNotice } from "../../shared/execution-learning.ts";
import type { HarnessRun, HarnessTask } from "../types.ts";
import type { ExecutionLearning, LearningCohort } from "../../shared/execution-learning.ts";
import type { NormalizedUsage } from "../runs/usage-types.ts";
import { classifyProviderFailure } from "../agents/provider-failure.ts";
import { charge } from "./charge.ts";

export type LearningRun = Pick<HarnessRun, "id" | "taskId" | "agent" | "startedAt"> &
  Partial<Pick<HarnessRun, "projectId" | "completedAt" | "blockedReason" | "metrics" | "modelPoolId" |
    "resolvedIdentity" | "preparedSkill" | "review" | "stepId">> & {
    status: string; effort?: string;
    routingDecision?: { provider: string; configuredModel?: string; effectiveEffort?: string };
  };
export type LearningTask = Pick<HarnessTask, "id" | "projectId"> & {
  resolution?: string; completedAt?: string;
  mergeRequest?: { state?: string; mergedAt?: string };
  artifactHandoff?: { status: string; acknowledgedAt?: string };
  checkRound?: number;
  messages?: ReadonlyArray<{ author: string; body: string; createdAt?: string }>;
};
export type LearningEvidence = { operatorInterventions: number; verificationFailures: number };
export type { LearningCohort } from "../../shared/execution-learning.ts";
export type LearningPattern = { category: string; runIds: string[]; taskIds: string[]; controlTaskIds: string[]; controlRunIds: string[]; cohort: LearningCohort; skill?: string };
export type LearningReport = Omit<ExecutionLearning, "patterns"> & {
  patterns: LearningPattern[]; cohorts: Array<{ cohort: LearningCohort; runs: number; accepted: number; priced: number; timed: number }>;
  evidence: LearningEvidence;
};

function category(run: LearningRun): string | undefined {
  if (run.review && !run.review.approved) return "review";
  if (run.status !== "blocked" && run.status !== "failed") return undefined;
  const reason = run.blockedReason ?? "";
  if (/mechanical|verification|checks? failed|test(?:s|ing)? failed/i.test(reason)) return "verification";
  if (classifyProviderFailure(reason)) return "provider";
  if (/timeout|timed out/i.test(reason)) return "timeout";
  return "execution";
}

function cohort(run: LearningRun): LearningCohort {
  return { project: run.projectId ?? "Unassigned", workflow: run.metrics?.workflow ?? "Unknown",
    model: run.resolvedIdentity?.resolvedModel || run.routingDecision?.configuredModel || run.modelPoolId || "Unknown",
    effort: run.effort ?? run.routingDecision?.effectiveEffort ?? "Unknown",
    complexity: run.metrics?.complexity ?? "Unknown", class: run.metrics?.class ?? "Unknown" };
}

function accepted(task: LearningTask) {
  return (task.mergeRequest?.state === "merged" && Number.isFinite(Date.parse(task.mergeRequest.mergedAt ?? ""))) ||
    (task.artifactHandoff?.status === "acknowledged" && Number.isFinite(Date.parse(task.artifactHandoff.acknowledgedAt ?? "")));
}

export function executionLearning(runs: LearningRun[], tasks: LearningTask[], usage: Map<string, NormalizedUsage & { costUsd?: number }>,
  window?: { from: string; to: string; date: Intl.DateTimeFormat }, events = new Map<string, LearningEvidence>(), lifetimeRuns = runs): LearningReport {
  const unique = [...new Map(runs.map(run => [run.id, run])).values()];
  const completed = tasks.filter(task => task.resolution === "completed");
  const delivered = completed.filter(accepted);
  const byTask = new Map<string, LearningRun[]>();
  for (const run of new Map(lifetimeRuns.map(r => [r.id, r])).values()) {
    const attempts = byTask.get(run.taskId) ?? [];
    attempts.push(run);
    byTask.set(run.taskId, attempts);
  }
  const prices: number[] = [], times: number[] = [];
  for (const task of delivered) {
    const attempts = byTask.get(task.id) ?? [];
    if (!attempts.length) continue;
    const costs = attempts.map(run => ["included", "free"].includes(run.metrics?.billing ?? "") ? 0 : charge(run, usage.get(run.id) ?? {}));
    if (costs.every((cost): cost is number => cost !== null)) prices.push(costs.reduce((sum, cost) => sum + cost, 0));
    const end = Date.parse((task.mergeRequest?.state === "merged" ? task.mergeRequest.mergedAt : task.artifactHandoff?.acknowledgedAt) ?? "");
    const start = attempts.reduce((earliest, run) => Math.min(earliest, Date.parse(run.startedAt)), Infinity);
    if (Number.isFinite(start) && end >= start && attempts.every(run => Date.parse(run.startedAt) <= end)) times.push(end - start);
  }
  const patterns = new Map<string, LearningPattern>();
  const controls = new Map<string, Map<string, string>>();
  const cohorts = new Map<string, LearningReport["cohorts"][number]>();
  const evidence = { operatorInterventions: 0, verificationFailures: 0 };
  const deliveredIds = new Set(delivered.map(task => task.id));
  const failures = new Map<string, number>();
  const cohortTasks = new Map<string, Set<string>>();
  for (const run of unique) {
    const day = window && Number.isFinite(Date.parse(run.startedAt)) ? window.date.format(Date.parse(run.startedAt)) : null;
    if (window && (!day || day < window.from || day > window.to)) continue;
    const c = cohort(run), key = JSON.stringify(c);
    const row = cohorts.get(key) ?? { cohort: c, runs: 0, accepted: 0, priced: 0, timed: 0 };
    row.runs++;
    if (charge(run, usage.get(run.id) ?? {}) !== null) row.priced++;
    if (Number.isFinite(Date.parse(run.completedAt ?? "")) && Date.parse(run.completedAt!) >= Date.parse(run.startedAt)) row.timed++;
    if (deliveredIds.has(run.taskId)) {
      const ids = cohortTasks.get(key) ?? new Set<string>();
      ids.add(run.taskId); cohortTasks.set(key, ids); row.accepted = ids.size;
    }
    cohorts.set(key, row);
    const e = events.get(run.id);
    evidence.operatorInterventions += e?.operatorInterventions ?? 0;
    failures.set(run.taskId, (failures.get(run.taskId) ?? 0) +
      Math.max(e?.verificationFailures ?? 0, category(run) === "verification" ? 1 : 0));
    const failure = category(run);
    const skill = run.preparedSkill?.source === "harness" ? run.preparedSkill.name : undefined;
    if (failure && c.workflow !== "Unknown") {
      const pkey = JSON.stringify([key, failure, skill]);
      const pattern = patterns.get(pkey) ?? { category: failure, cohort: c, runIds: [], taskIds: [], controlTaskIds: [], controlRunIds: [], ...(skill ? { skill } : {}) };
      pattern.runIds.push(run.id);
      if (!pattern.taskIds.includes(run.taskId)) pattern.taskIds.push(run.taskId);
      patterns.set(pkey, pattern);
    } else if (run.status === "completed") {
      const controlKey = JSON.stringify([key, skill]);
      const ids = controls.get(controlKey) ?? new Map<string, string>();
      ids.set(run.id, run.taskId);
      controls.set(controlKey, ids);
    }
  }
  for (const task of tasks) {
    if (!failures.has(task.id)) continue;
    const retries = task.messages?.filter(message => {
      if (message.author !== "system" || message.body !== remediationNotice) return false;
      if (!window) return true;
      if (!message.createdAt || !Number.isFinite(Date.parse(message.createdAt))) return false;
      const day = window.date.format(Date.parse(message.createdAt));
      return day >= window.from && day <= window.to;
    }).length ?? 0;
    failures.set(task.id, Math.max(failures.get(task.id)!, task.checkRound ?? 0, retries));
  }
  for (const count of failures.values()) evidence.verificationFailures += count;
  return { outcomes: { completed: completed.length, accepted: delivered.length, priced: prices.length,
    averageCost: prices.length ? prices.reduce((a, b) => a + b, 0) / prices.length : null,
    timed: times.length, averageElapsedMs: times.length ? times.reduce((a, b) => a + b, 0) / times.length : null },
    patterns: [...patterns.values()].filter(p => p.runIds.length >= 2).map(p => {
      const matched = [...(controls.get(JSON.stringify([JSON.stringify(p.cohort), p.skill])) ?? [])]
        .filter(([, id]) => !p.taskIds.includes(id));
      return { ...p, runIds: p.runIds.sort(), controlRunIds: matched.map(([id]) => id).sort(),
        controlTaskIds: [...new Set(matched.map(([, id]) => id))].sort() };
    }),
    cohorts: [...cohorts.values()], evidence };
}
