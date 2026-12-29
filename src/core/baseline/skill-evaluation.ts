import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSkill, writeSkillIfCurrent } from "../catalog/skills-catalog.ts";
import { readIsolation } from "../agents/isolation/policy.ts";
import { getProject } from "../projects/registry.ts";
import { resolveOperationLaunch } from "../agents/config/operation-launch.ts";
import { modelNameOf } from "../agents/config/pool-equivalence.ts";
import { readJsonFile, withFileLock, writeJsonFile } from "../infra/fs.ts";
import { isProposalTicket, parseProposalFields } from "../proposals/ticket.ts";
import { getTask } from "../tasks/store.ts";
import { admitBudget, initialBudget, recordBudgetUsage, validateBudgetPolicy, type BudgetPolicy } from "../tasks/execution-budget.ts";

export type SkillCase = { id: string; skill: string; sourceRunId: string; prompt: string; required: string[] };
export type SkillCaseResult = {
  caseId: string; passed: boolean; checks: number; failures: number; failedChecks?: number[]; interventions: number | null;
  retries: number | null; elapsedMs: number; cost: number | null; complete: boolean;
};
export type SkillGrade = "improved" | "rejected" | "inconclusive";
export function derivedRunIds(description: string) {
  const evidence = /Evidence runs:\s*([^\n]+)/i.exec(description)?.[1];
  return [...new Set(evidence?.split(",").map(id => id.trim().replace(/[.;]+$/, "")).filter(Boolean) ?? [])].sort();
}

export function selectHeldOutCases(cases: SkillCase[], skill: string, derived: string[]) {
  if (!derived.length || !derived.every(id => typeof id === "string" && id.length > 0)) throw Error("Derivation runs are required.");
  return cases.filter(row => row.skill === skill && !derived.includes(row.sourceRunId));
}

export function gradeSkillEvaluation(base: SkillCaseResult[], candidate: SkillCaseResult[], mode: "live" | "fixture"): SkillGrade {
  if (base.length !== candidate.length || new Set(base.map(r => r.caseId)).size !== base.length ||
      base.some((r, i) => r.caseId !== candidate[i]?.caseId)) return "inconclusive";
  const regressed = candidate.some((after, index) => {
    const before = base[index];
    if (!before?.complete || !after.complete) return false;
    if (after.failures > before.failures || (before.passed && !after.passed)) return true;
    return Boolean(before.failedChecks && after.failedChecks?.some(check => !before.failedChecks!.includes(check)));
  });
  if (regressed) return "rejected";
  if (mode !== "live" || base.length < 2 || [...base, ...candidate].some(r =>
    !r.complete || !r.checks || r.cost === null || !Number.isFinite(r.cost) || r.cost < 0)) return "inconclusive";
  return candidate.every(r => r.passed && r.failures === 0) &&
    base.some(r => !r.passed || r.failures > 0) ? "improved" : "inconclusive";
}

function containsPhrase(text: string, value: string) {
  const haystack = text.toLocaleLowerCase().replace(/\s+/g, " ");
  const phrase = value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
  if (!phrase) return false;
  let at = haystack.indexOf(phrase);
  while (at >= 0) {
    const before = at === 0 ? "" : haystack[at - 1]!;
    const after = haystack[at + phrase.length] ?? "";
    if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true;
    at = haystack.indexOf(phrase, at + 1);
  }
  return false;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type TrialContext = {
  skill: string; baseline: string; proposalDigest: string; projectId: string; isolation: string;
  model: string; effort: string; budget: BudgetPolicy; cases: SkillCase[]; derived: string[];
};
export type TrialRequest = { proposalId: string; projectId: string; candidate: string; derived: string[]; caseIds: string[] };
export type Evaluation = {
  id: string; fingerprint: string; proposalId: string; skill: string; baseline: string; candidate: string;
  context: string; projectId: string; model: string; effort: string; isolation: string; budget: BudgetPolicy; caseIds: string[]; criteria: string; deadline: number;
  state: "running" | "complete" | "interrupted" | "adopting" | "adopted" | "rolled-back";
  interruption?: "timeout" | "budget" | "context-changed" | "provider-failed";
  mode: "live" | "fixture"; grade: SkillGrade; base: SkillCaseResult[]; next: SkillCaseResult[];
};
export type TrialExecutor = (context: Omit<TrialContext, "cases">, skill: string, example: Pick<SkillCase, "id" | "prompt">, signal: AbortSignal) =>
  Promise<{ caseId: string; reply: string; elapsedMs: number; cost: number | null; complete: boolean; interventions?: number | null; retries?: number | null }>;

export function skillEvaluationService(root: string, dependencies: {
  context: (input: TrialRequest, allowAdopted?: boolean, rollbackRecovery?: boolean) => Promise<TrialContext>;
  execute: TrialExecutor;
  mode: "live" | "fixture";
  write?: (skill: string, expected: string, content: string) => Promise<void>;
}) {
  const file = (id: string) => {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error("Invalid proposal ID.");
    return path.join(root, "data/state/skill-evaluations", digest(id) + ".json");
  };
  async function stored(target: string) {
    const row = await readJsonFile<Evaluation | null>(root, target, null);
    if (row?.state === "running" && row.deadline <= Date.now()) {
      row.state = "interrupted";
      row.grade = "inconclusive";
      await writeJsonFile(root, target, row);
    }
    return row;
  }
  async function get(id: string) {
    const target = file(id);
    return withFileLock(root, target, () => stored(target));
  }
  async function run(input: TrialRequest, admitted?: (report: Evaluation) => void) {
    const context = await dependencies.context(input);
    const eligible = selectHeldOutCases(context.cases, context.skill, context.derived);
    if (!Array.isArray(input.caseIds) || input.caseIds.length < 2 || input.caseIds.length > 10 ||
        new Set(input.caseIds).size !== input.caseIds.length || input.caseIds.some(id => !eligible.some(c => c.id === id)))
      throw Error("Select at least two eligible held out cases.");
    const cases = eligible.filter(c => input.caseIds.includes(c.id));
    const policy = validateBudgetPolicy(context.budget);
    if (!policy.elapsedMs || !policy.attempts || policy.attempts < cases.length * 2)
      throw Error("The project budget must cover both arms and set an elapsed limit.");
    const contextHash = digest([context, cases]);
    const fingerprint = digest([input.proposalId, input.candidate, contextHash, dependencies.mode]);
    const target = file(input.proposalId);
    const claim = await withFileLock(root, target, async () => {
      const previous = await readJsonFile<Evaluation | null>(root, target, null);
      if (previous?.state === "running" && previous.deadline > Date.now()) throw Error("Evaluation already running.");
      if (previous?.state === "adopting") throw Error("Finish or roll back the adoption first.");
      if (previous?.state === "adopted") throw Error("Roll back the adopted candidate first.");
      if (previous?.fingerprint === fingerprint && previous.state === "complete") return { row: previous, start: false };
      if (previous?.state === "complete") throw Error("A completed evaluation already exists. Review or adopt it before changing the candidate.");
      const row: Evaluation = { id: randomUUID(), fingerprint, proposalId: input.proposalId, skill: context.skill,
        baseline: context.baseline, candidate: input.candidate, context: contextHash, projectId: context.projectId,
        model: context.model, effort: context.effort, isolation: context.isolation, budget: policy, caseIds: cases.map(c => c.id),
        criteria: "All required checks pass without regressions on at least two held out cases.",
        deadline: Date.now() + policy.elapsedMs!, state: "running", mode: dependencies.mode,
        grade: "inconclusive", base: [], next: [] };
      await writeJsonFile(root, target, row);
      return { row, start: true };
    });
    admitted?.(claim.row);
    if (!claim.start) return claim.row;
    const { row } = claim;
    const signal = AbortSignal.timeout(policy.elapsedMs);
    let budget = initialBudget(policy);
    budget.startedAt = Date.now();
    try {
      for (const example of cases) for (const arm of ["base", "next"] as const) {
        const runId = randomUUID();
        const admitted = admitBudget(budget, policy, { runId, round: false, now: Date.now() });
        if (!admitted.allowed) throw Error(admitted.reason);
        budget = admitted.state;
        signal.throwIfAborted();
        const { cases: _protected, ...trialContext } = context;
        const result = await dependencies.execute(trialContext, arm === "base" ? context.baseline : input.candidate, { id: example.id, prompt: example.prompt }, signal);
        if (result.caseId !== example.id || !result.complete || !result.reply) throw Error("Invalid trial result.");
        const failedChecks = example.required.flatMap((token, index) => containsPhrase(result.reply, token) ? [] : [index]);
        const failures = failedChecks.length;
        row[arm].push({ caseId: result.caseId, passed: failures === 0, checks: example.required.length, failures, failedChecks,
          interventions: result.interventions ?? null, retries: result.retries ?? null, elapsedMs: result.elapsedMs, cost: result.cost, complete: result.complete });
        budget = recordBudgetUsage(budget, runId, result.cost === null
          ? { billing: "unknown" } : { billing: "metered", usd: result.cost });
      }
      const current = await dependencies.context(input);
      if (digest([current, selectHeldOutCases(current.cases, current.skill, current.derived).filter(c => input.caseIds.includes(c.id))]) !== contextHash)
        throw Error("Proposal or evaluation context changed.");
      row.grade = gradeSkillEvaluation(row.base, row.next, row.mode);
      row.state = "complete";
    } catch (error) {
      row.state = "interrupted";
      row.grade = "inconclusive";
      const message = error instanceof Error ? error.message : "";
      row.interruption = signal.aborted ? "timeout" : /budget|limit|spend|attempt/i.test(message) ? "budget" :
        /changed|scope|proposal/i.test(message) ? "context-changed" : "provider-failed";
    }
    await withFileLock(root, target, async () => {
      const latest = await readJsonFile<Evaluation | null>(root, target, null);
      if (latest?.id === row.id && latest.state === "running") await writeJsonFile(root, target, row);
    });
    return row;
  }

  async function decide(input: TrialRequest, id: string, action: "adopt" | "rollback") {
    const target = file(input.proposalId);
    return withFileLock(root, target, async () => {
      const row = await readJsonFile<Evaluation | null>(root, target, null);
      if (!row || row.id !== id || !dependencies.write) throw Error("Evaluation changed.");
      if (action === "adopt") {
        if (row.state === "adopting") {
          if (input.candidate !== row.candidate) throw Error("The candidate changed during adoption recovery.");
          const current = await dependencies.context(input, true);
          const cases = selectHeldOutCases(current.cases, current.skill, current.derived).filter(c => row.caseIds.includes(c.id));
          const recoveredContext = { ...current, baseline: row.baseline };
          if (current.baseline !== row.baseline && current.baseline !== row.candidate ||
              digest([recoveredContext, cases]) !== row.context) throw Error("The proposal or evaluation configuration changed during adoption recovery.");
          if (current.baseline !== row.candidate) await dependencies.write(row.skill, row.baseline, row.candidate);
        } else {
          const current = await dependencies.context(input);
          if (row.state !== "complete" || row.grade !== "improved" || row.mode !== "live" ||
              row.context !== digest([current, selectHeldOutCases(current.cases, current.skill, current.derived).filter(c => row.caseIds.includes(c.id))]) ||
              row.candidate !== input.candidate || current.baseline !== row.baseline) throw Error("Review a current successful evaluation first.");
          row.state = "adopting";
          await writeJsonFile(root, target, row);
          await dependencies.write(row.skill, row.baseline, row.candidate);
        }
        row.state = "adopted";
      } else {
        if (row.state !== "adopted" && row.state !== "adopting") throw Error("No adopted candidate to roll back.");
        const current = await dependencies.context(input, true, true);
        if (current.baseline === row.candidate) await dependencies.write(row.skill, row.candidate, row.baseline);
        else if (current.baseline !== row.baseline) throw Error("Skill changed after evaluation.");
        row.state = "rolled-back";
      }
      await writeJsonFile(root, target, row);
      return row;
    });
  }
  return { get, run, decide };
}

export async function evaluationContext(root: string, input: TrialRequest, allowAdopted = false, rollbackRecovery = false): Promise<TrialContext> {
  const task = await getTask(root, input.proposalId);
  if (!task || !isProposalTicket(task) || (task.resolution && !allowAdopted)) throw Error("Select an open skill proposal.");
  const fields = parseProposalFields(task);
  const match = /^skills\/([a-z][a-z0-9-]*)\/SKILL\.md$/.exec(fields.targetPath);
  if (fields.kind !== "skill" || !match) throw Error("Select a local skill proposal.");
  const skill = match[1]!;
  const binding = await readSkill(root, skill);
  if (binding.source !== "harness") throw Error("Only local skills can be adopted.");
  if (!input.candidate.trim() || input.candidate.length > 65536 || (!allowAdopted && input.candidate === binding.content))
    throw Error("Provide the reviewed complete skill document.");
  if (rollbackRecovery) return { skill, baseline: binding.content,
    proposalDigest: digest([task.id, task.description, task.updatedAt]), projectId: input.projectId,
    isolation: "adoption-recovery", model: "recorded evaluation", effort: "recorded evaluation",
    budget: { attempts: 1, elapsedMs: 1, unknownCost: "allow" }, cases: [], derived: [] };
  const project = await getProject(root, input.projectId);
  const isolation = await readIsolation(root, input.projectId);
  if (!project || project.status !== "active" || !project.executionBudget || !isolation) throw Error("Select an active project with approved isolation and a budget.");
  const raw: unknown = JSON.parse(await readFile(path.join(root, "data/state/skill-holdouts.json"), "utf8"));
  if (!Array.isArray(raw) || !raw.every((c: SkillCase) => c && /^[a-zA-Z0-9_-]{1,80}$/.test(c.id) &&
      typeof c.skill === "string" && typeof c.sourceRunId === "string" && c.sourceRunId.length > 0 &&
      typeof c.prompt === "string" && c.prompt.length > 0 && c.prompt.length <= 16000 &&
      Array.isArray(c.required) && c.required.length > 0 && c.required.length <= 20 &&
      c.required.every(v => typeof v === "string" && v.length > 0 && v.length <= 300))) throw Error("Invalid protected holdout corpus.");
  const derived = derivedRunIds(fields.rationale);
  if (!derived.length) throw Error("The proposal must identify its source runs.");
  const cases = selectHeldOutCases(raw as SkillCase[], skill, derived);
  if (input.caseIds.some(id => !cases.some(c => c.id === id))) throw Error("The holdout selection changed.");
  const launch = await resolveOperationLaunch(root, "skill-evaluation");
  return { skill, baseline: binding.content, proposalDigest: digest([task.id, task.description, task.updatedAt]),
    projectId: project.id, isolation: isolation.digest, model: modelNameOf(launch.pool), effort: launch.effort ?? "medium",
    budget: project.executionBudget, cases, derived };
}

export const localSkillWriter = writeSkillIfCurrent;
