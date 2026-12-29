import { expect, it } from "vitest";
import { executionLearning, type LearningRun, type LearningTask } from "../src/core/metrics/execution-learning.ts";
import { collectExecutionEvidence } from "../src/core/metrics/execution-evidence.ts";
import { learningRecommendations } from "../src/core/metrics/learning-recommendations.ts";

const run: LearningRun = {
  id: "run1", taskId: "task1", agent: "codex", status: "completed", startedAt: "2026-01-01T10:00:00Z",
  completedAt: "2026-01-01T10:01:00Z", metrics: { workflow: "code-feature", billing: "metered", retry: false }
};
const task: LearningTask = { id: "task1", projectId: "p", resolution: "completed",
  completedAt: "2026-01-01T10:02:00Z", mergeRequest: { state: "merged", mergedAt: "2026-01-01T10:02:00Z" } };

it("distinguishes accepted deliveries from completed tasks and excludes incomplete prices", () => {
  const result = executionLearning([run, { ...run, id: "run2", taskId: "task2" },
    { ...run, id: "run3", taskId: "task3" }],
    [task, { ...task, id: "task2", mergeRequest: { state: "open" } }, { ...task, id: "task3" }],
    new Map([["run1", { costUsd: 2 }]]));
  expect(result.outcomes).toMatchObject({ completed: 3, accepted: 2, priced: 1, averageCost: 2,
    timed: 2, averageElapsedMs: 120000 });
});

it("deduplicates events and exposes bounded failure evidence without raw messages", () => {
  const failed = { ...run, status: "blocked", blockedReason: "secret: mechanical checks failed",
    preparedSkill: { name: "test", source: "harness" as const, bodySha256: "abc" } };
  const result = executionLearning([failed, failed, { ...failed, id: "run2" }], [task], new Map());
  expect(result.patterns).toEqual([expect.objectContaining({ category: "verification", runIds: ["run1", "run2"] })]);
  expect(JSON.stringify(result)).not.toContain("secret");
});

it("requires repeated evidence before recommending a change", () => {
  const result = executionLearning([{ ...run, status: "blocked", blockedReason: "timeout" }], [task], new Map());
  expect(result.patterns).toEqual([]);
});

it("keeps failures from different task cohorts separate", () => {
  const failed = { ...run, status: "blocked", blockedReason: "timeout",
    preparedSkill: { name: "test", source: "harness" as const, bodySha256: "abc" } };
  const result = executionLearning([failed, { ...failed, id: "run2", metrics: { ...failed.metrics!, workflow: "other" } }],
    [task], new Map());
  expect(result.patterns).toEqual([]);
});

it("does not count an unconfirmed merge as accepted", () => {
  const result = executionLearning([run], [{ ...task, mergeRequest: { state: "open", mergedAt: "2026-01-01T10:02:00Z" } }], new Map());
  expect(result.outcomes.accepted).toBe(0);
});

it("counts repeated event sequences once and drops transcript text", async () => {
  async function* events() {
    const event = { seq: 1, at: "2026-01-01T10:00:00Z", type: "operator_message" as const, text: "private message" };
    yield event; yield event;
    yield { seq: 2, at: event.at, type: "error" as const, text: "mechanical checks failed: private" };
  }
  const result = await collectExecutionEvidence(events());
  expect(result.evidence).toEqual({ operatorInterventions: 1, verificationFailures: 1 });
  expect(JSON.stringify(result)).not.toContain("private");
});

it("only recommends changes for identified, repeated matched evidence", () => {
  const failed = { ...run, projectId: "p", modelPoolId: "model", effort: "high", status: "blocked",
    metrics: { ...run.metrics!, complexity: "medium", class: "frontier" }, blockedReason: "mechanical checks failed",
    preparedSkill: { name: "test", source: "harness" as const, bodySha256: "abc" } };
  expect(learningRecommendations(executionLearning([failed, { ...failed, id: "retry" }], [task], new Map()))).toEqual([]);
  const controls = ["ok1", "ok2"].map((id, i) => ({ ...run, id, taskId: `ok-task${i}`, projectId: "p", modelPoolId: "model",
    effort: "high", preparedSkill: failed.preparedSkill, metrics: { ...run.metrics!, complexity: "medium", class: "frontier" } }));
  const suggestionReport = executionLearning([failed, { ...failed, id: "run2", taskId: "task2" }, ...controls],
    [task, ...controls.map(r => ({ ...task, id: r.taskId }))], new Map());
  const suggestions = learningRecommendations(suggestionReport);
  expect(suggestions).toHaveLength(1);
  expect(suggestions[0]?.rationale).toContain("ok1");
  expect(suggestions[0]).toMatchObject({ kind: "skill", targetPath: "skills/test/SKILL.md", runIds: ["run1", "run2"] });
  expect(learningRecommendations(executionLearning([failed], [task], new Map()))).toEqual([]);
});

it("requires successful matched controls before recommending a change", () => {
  const failed = { ...run, projectId: "p", modelPoolId: "model", effort: "high", status: "blocked",
    metrics: { ...run.metrics!, complexity: "medium", class: "frontier" }, blockedReason: "mechanical checks failed",
    preparedSkill: { name: "test", source: "harness" as const, bodySha256: "abc" } };
  const passing = { ...run, projectId: "p", modelPoolId: "model", effort: "high", metrics: failed.metrics, preparedSkill: failed.preparedSkill };
  const result = executionLearning([failed, { ...failed, id: "run2", taskId: "task2" },
    { ...passing, id: "ok1", taskId: "ok-task1" }, { ...passing, id: "ok2", taskId: "ok-task2" }],
    [task, { ...task, id: "task2" }, { ...task, id: "ok-task1" }, { ...task, id: "ok-task2" }], new Map());
  expect(result.patterns[0]?.controlTaskIds).toEqual(["ok-task1", "ok-task2"]);
  expect(learningRecommendations(result)).toHaveLength(1);
});

it("counts remediation after recovery without double counting events and measures wall time until delivery", () => {
  const events = new Map([[run.id, { operatorInterventions: 0, verificationFailures: 0 }]]);
  const retry = { author: "system", body: "Mechanical checks failed. Re-running author with the failure attached." };
  const result = executionLearning([run, { ...run, id: "parallel" }], [{ ...task, checkRound: 0,
    messages: [retry, retry, { ...retry, author: "operator" }],
    mergeRequest: { state: "merged", mergedAt: "2026-01-01T10:04:00Z" } }], new Map(), undefined, events);
  expect(result.evidence.verificationFailures).toBe(2);
  expect(result.outcomes.averageElapsedMs).toBe(240000);
});
