import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { derivedRunIds, gradeSkillEvaluation, selectHeldOutCases, type SkillCaseResult } from "../src/core/baseline/skill-evaluation.ts";

const good: SkillCaseResult = { caseId: "a", passed: true, checks: 2, failures: 0, interventions: 0, retries: 0, elapsedMs: 20, cost: 1, complete: true };
it("rejects regressions even when cheaper, and treats incomplete or unknown costs honestly", () => {
  const base = [{ ...good, passed: false, failures: 1 }, { ...good, caseId: "b" }];
  const improved = [{ ...good, cost: 0.5 }, { ...good, caseId: "b", cost: 0.5 }];
  expect(gradeSkillEvaluation(base, improved, "live")).toBe("improved");
  expect(gradeSkillEvaluation(base, [improved[0]!, { ...improved[1]!, passed: false, failures: 1, cost: 0 }], "live")).toBe("rejected");
  expect(gradeSkillEvaluation([{ ...good, passed: false, failures: 1, failedChecks: [0] }],
    [{ ...good, passed: false, failures: 1, failedChecks: [1] }], "live")).toBe("rejected");
  expect(gradeSkillEvaluation(base, [{ ...improved[0]!, cost: null }, improved[1]!], "live")).toBe("inconclusive");
  expect(gradeSkillEvaluation(base, improved, "fixture")).toBe("inconclusive");
  expect(gradeSkillEvaluation([{ ...good, passed: false, failures: 1, failedChecks: [0] }],
    [{ ...good, passed: false, failures: 1, failedChecks: [1] }], "live")).toBe("rejected");
  expect(gradeSkillEvaluation(base, [{ ...improved[0]!, complete: false }, improved[1]!], "live")).toBe("inconclusive");
});

it("excludes derivation runs and returns only matching cases without exposing checks", () => {
  const cases = [
    { id: "a", skill: "planning", sourceRunId: "run-1", prompt: "Plan", required: ["hidden"] },
    { id: "b", skill: "planning", sourceRunId: "run-2", prompt: "Plan", required: ["secret"] },
    { id: "c", skill: "other", sourceRunId: "run-3", prompt: "Plan", required: ["other"] }
  ];
  expect(derivedRunIds("Evidence runs: run-1, run-2.")).toEqual(["run-1", "run-2"]);
  expect(selectHeldOutCases(cases, "planning", ["run-1"]).map(row => row.id)).toEqual(["b"]);
  expect(() => selectHeldOutCases(cases, "planning", [])).toThrow();
});

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createSkill, readSkill } from "../src/core/catalog/skills-catalog.ts";
import { localSkillWriter, skillEvaluationService, type TrialContext } from "../src/core/baseline/skill-evaluation.ts";

async function serviceSetup(executor: (skill: string, id: string, signal: AbortSignal) => Promise<{ reply: string; cost: number | null }>) {
  const root = await mkdtemp(path.join(tmpdir(), "mc-skill-eval-"));
  await ensureHarnessRepository(root);
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const cases = ["one", "two"].map(id => ({ id, skill: "planning", sourceRunId: "source-" + id, prompt: "Plan", required: ["complete"] }));
  let revision = "proposal-v1";
  const context: TrialContext = { skill: "planning", baseline: "old", proposalDigest: "proposal-v1", projectId: "project",
    isolation: "isolation-v1", model: "model", effort: "medium", budget: { attempts: 4, elapsedMs: 20000, unknownCost: "block" },
    cases, derived: ["derived-run"] };
  const writes: string[] = [];
  let currentBinding = "old";
  let failNextWrite = false;
  const current = skillEvaluationService(root, {
    context: async () => ({ ...context, baseline: currentBinding, proposalDigest: revision }),
    execute: async (_context, skill, example, signal) => {
      const result = await executor(skill, example.id, signal);
      return { caseId: example.id, complete: true, elapsedMs: 10, ...result };
    },
    mode: "live",
    write: async (_name, expected, content) => { if (expected !== currentBinding) throw Error("changed"); if (failNextWrite) { failNextWrite = false; throw Error("write failed"); } currentBinding = content; writes.push(content); }
  });
  const input = { proposalId: "proposal-1", projectId: "project", candidate: "new", derived: ["derived-run"], caseIds: ["one", "two"] };
  return { root, current, input, writes, mutate: (next: string) => { revision = next; }, failNextWrite: () => { failNextWrite = true; } };
}

it("runs matched isolated cases once, adopts only an improvement, then retains rollback", async () => {
  let calls = 0;
  const { current, input, writes } = await serviceSetup(async (skill) => {
    calls++;
    return { reply: skill === "new" ? "complete" : "missing", cost: 0.02 };
  });
  const report = await current.run(input);
  expect(report.grade).toBe("improved");
  expect(report.base.map(row => row.passed)).toEqual([false, false]);
  expect(report.next.map(row => row.passed)).toEqual([true, true]);
  expect((await current.run(input)).id).toBe(report.id);
  expect(calls).toBe(4);
  await current.decide(input, report.id, "adopt");
  expect(writes).toEqual(["new"]);
  await expect(current.run(input)).rejects.toThrow("Roll back");
  await current.decide(input, report.id, "rollback");
  expect(writes).toEqual(["new", "old"]);
});

it("blocks a concurrent duplicate and records an interrupted arm without retrying", async () => {
  let release = () => {};
  let entered = false;
  let first = true;
  const { current, input } = await serviceSetup(async (_skill, _id, signal) => {
    if (first) {
      first = false;
      entered = true;
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        signal.addEventListener("abort", () => reject(Error("aborted")), { once: true });
      });
    }
    return { reply: "complete", cost: 0.01 };
  });
  const admitted = vi.fn();
  await expect(current.run({ ...input, caseIds: ["one"] }, admitted)).rejects.toThrow("at least two");
  expect(admitted).not.toHaveBeenCalled();
  const running = current.run(input, admitted);
  await vi.waitFor(() => expect(entered).toBe(true));
  const saved = await current.get(input.proposalId);
  expect(saved?.state).toBe("running");
  expect(admitted).toHaveBeenCalledWith(saved);
  await expect(current.run(input, admitted)).rejects.toThrow("already running");
  expect(admitted).toHaveBeenCalledTimes(1);
  release();
  const report = await running;
  expect(report.state).toBe("complete");
  expect(report.base).toHaveLength(2);
  expect(report.next).toHaveLength(2);
});


it("stores interrupted status when a trial context changes mid comparison", async () => {
  const { current, input, mutate } = await serviceSetup(async (_skill) => {
    mutate("proposal-v2");
    return { reply: "complete", cost: 0.01 };
  });
  const report = await current.run(input);
  expect(report.state).toBe("interrupted");
  expect(report.grade).toBe("inconclusive");
  expect(report.interruption).toBe("context-changed");
  expect((await current.get(input.proposalId))?.state).toBe("interrupted");
});

it("does not replace a completed report when the candidate changes", async () => {
  const { current, input } = await serviceSetup(async (skill) => ({ reply: skill === "new" ? "complete" : "missing", cost: 0.01 }));
  const report = await current.run(input);
  await expect(current.run({ ...input, candidate: "different candidate" })).rejects.toThrow("completed evaluation");
  expect((await current.get(input.proposalId))?.id).toBe(report.id);
  expect((await current.get(input.proposalId))?.candidate).toBe("new");
});

it("does not recover an interrupted adoption after its proposal changes", async () => {
  const { current, input, mutate, failNextWrite } = await serviceSetup(async skill => ({ reply: skill === "new" ? "complete" : "missing", cost: 0.01 }));
  const report = await current.run(input);
  failNextWrite();
  await expect(current.decide(input, report.id, "adopt")).rejects.toThrow("write failed");
  expect((await current.get(input.proposalId))?.state).toBe("adopting");
  await expect(current.decide({ ...input, candidate: "replacement candidate" }, report.id, "adopt")).rejects.toThrow("candidate changed");
  mutate("proposal-v2");
  await expect(current.decide(input, report.id, "adopt")).rejects.toThrow("proposal or evaluation configuration changed");
  expect((await current.get(input.proposalId))?.state).toBe("adopting");
});

it("adopts and rolls back through the catalog writer after proposal resolution", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-skill-real-writer-"));
  await ensureHarnessRepository(root);
  try {
    await createSkill(root, { name: "evaluation-target", description: "Evaluation target", body: "Old instructions." });
    const baseline = (await readSkill(root, "evaluation-target")).content;
    const candidate = "---\nname: evaluation-target\ndescription: Evaluation target\n---\n\nNew instructions.\n";
    const context: TrialContext = { skill: "evaluation-target", baseline, proposalDigest: "proposal-v1", projectId: "project",
      isolation: "isolation-v1", model: "model", effort: "medium", budget: { attempts: 4, elapsedMs: 20000, unknownCost: "block" },
      cases: ["one", "two"].map(id => ({ id, skill: "evaluation-target", sourceRunId: "source-" + id, prompt: "Plan", required: ["complete"] })), derived: ["derived"] };
    let resolved = false;
    const current = skillEvaluationService(root, {
      context: async (_input, allowAdopted, rollbackRecovery) => ({ ...context,
        baseline: (await readSkill(root, "evaluation-target")).content,
        proposalDigest: resolved && !rollbackRecovery ? "changed-proposal" : context.proposalDigest,
        cases: rollbackRecovery ? [] : context.cases, derived: rollbackRecovery ? [] : context.derived,
        ...((resolved || allowAdopted) ? {} : {}) }),
      execute: async (_context, skill, example) => ({ caseId: example.id, complete: true, elapsedMs: 1, cost: 0.01, reply: skill === candidate ? "complete" : "missing" }),
      mode: "live", write: (name, expected, content) => localSkillWriter(root, name, expected, content)
    });
    const input = { proposalId: "proposal-real", projectId: "project", candidate, derived: ["derived"], caseIds: ["one", "two"] };
    const report = await current.run(input);
    expect(report.grade).toBe("improved");
    await current.decide(input, report.id, "adopt");
    expect((await readSkill(root, "evaluation-target")).content).toBe(candidate);
    resolved = true;
    await current.decide(input, report.id, "rollback");
    expect((await readSkill(root, "evaluation-target")).content).toBe(baseline);
  } finally { await rm(root, { recursive: true, force: true }); }
});
