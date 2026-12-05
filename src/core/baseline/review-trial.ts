import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import { parseAgentKitId } from "../catalog/agentkit.ts";
import { ensureHarnessRepository } from "../bootstrap/repository.ts";
import type { SkillRevision } from "../types.ts";
import type { EvalCase } from "../evals/types.ts";
import { loadEvalCaseFile } from "../evals/load.ts";
import { bundledEvalCorpusDir } from "../evals/paths.ts";
import { validateWorkflow } from "../workflows/validate.ts";
import type { WorkflowDefinition } from "../workflows/types.ts";
import type { ReviewSnapshot } from "./review-source.ts";
import { replayEvalCase } from "./replay.ts";

export interface ReviewTrial {
  pairId: string;
  caseId: string;
  routing: string[];
  terminal: boolean;
  checksPassed: boolean;
  reviewEvidence: "accurate" | "incorrect" | "missing";
  attempts: number | null;
  elapsedMs: number;
}

function matchedReviewTrials(base: ReviewTrial, candidate: ReviewTrial) {
  return Boolean(base.pairId && base.pairId === candidate.pairId && base.caseId && base.caseId === candidate.caseId &&
    [base, candidate].every(trial => trial.terminal && trial.attempts !== null && trial.attempts > 0 && trial.routing.length === trial.attempts) &&
    JSON.stringify(base.routing) === JSON.stringify(candidate.routing));
}

export function gradeReviewPair(base: ReviewTrial, candidate: ReviewTrial): "baseline" | "candidate" {
  return matchedReviewTrials(base, candidate) && base.checksPassed && candidate.checksPassed &&
    base.reviewEvidence === "incorrect" && candidate.reviewEvidence === "accurate" ? "candidate" : "baseline";
}

function suppliedDigests(skill: SkillRevision | null) {
  if (!skill) return null;
  const digests = [skill.bodySha256, ...(skill.references ?? []).map(ref => ref.bodySha256)];
  return digests.every(digest => /^[a-f0-9]{64}$/.test(digest)) ? digests.join(" ") : null;
}

export function gradePlanningSkillPair(base: ReviewPair["base"], candidate: ReviewPair["next"]): "baseline" | "candidate" {
  const baselineDigest = suppliedDigests(base.planningSkill);
  const candidateDigest = suppliedDigests(candidate.planningSkill);
  if (!baselineDigest || !candidateDigest || baselineDigest === candidateDigest) return "baseline";
  const repaired = base.checks.total > 0 && base.checks.total === candidate.checks.total &&
    base.checks.failed > 0 && base.checks.unsupported === 0 && candidate.checks.passed === candidate.checks.total &&
    base.trial.reviewEvidence !== "missing" && base.trial.reviewEvidence === candidate.trial.reviewEvidence;
  return matchedReviewTrials(base.trial, candidate.trial) && repaired && candidate.trial.checksPassed ? "candidate" : "baseline";
}

async function runTrial(template: string, workflow: WorkflowDefinition, example: EvalCase, pairId: string, skills: ReviewSnapshot["skills"]) {
  const observations: ReviewTrial["reviewEvidence"][] = [];
  const planning = skills.find(skill => skill.name === workflow.steps["plan"]?.skill);
  const reviewer = skills.find(skill => skill.name === workflow.steps["review"]?.skill);
  let planningSkillObserved = false;
  const start = performance.now();
  const result = await replayEvalCase(example, new Map([[workflow.id, workflow]]), template, template, (request) => {
    if (request.task.workflowRun?.currentStepId === "plan" && planning && request.prompt.includes(`## Required skill: ${planning.name}\n\n${planning.content}`)) {
      planningSkillObserved = true;
    }
    if (request.task.workflowRun?.currentStepId !== "review") return;
    if (reviewer && !request.prompt.includes(`## Required skill: ${reviewer.name}\n\n${reviewer.content}`)) {
      observations.push("missing");
      return;
    }
    const checks = request.prompt.match(/^## Checks\n([^\n]+)$/m)?.[1];
    // This fixture has no recorded revision. A reviewer answer is not evidence that checks ran.
    if (request.task.validatedAuthorRevision || request.task.lastCheckFailure) observations.push("missing");
    else if (checks === "No verified check result for this revision.") observations.push("accurate");
    else if (checks === "Mechanical checks passed before this review (workflow advanced past checks).") observations.push("incorrect");
    else observations.push("missing");
  });
  const runtime = result.runtime;
  const trial: ReviewTrial = {
    pairId, caseId: result.caseId, terminal: runtime?.terminal === true,
    checksPassed: result.passed && result.structuralChecks.total > 0 &&
      result.structuralChecks.passed === example.outcome.deterministicChecks?.length,
    reviewEvidence: observations.length === 1 ? observations[0]! : "missing",
    routing: (runtime?.routingChoices ?? []).flatMap(({ stepId, agent, modelPoolId, effort }) =>
      stepId && agent && modelPoolId && effort ? [`${stepId}/${agent}/${modelPoolId}/${effort}`] : []),
    attempts: runtime?.attempts ?? null, elapsedMs: Math.round(performance.now() - start)
  };
  return { planningSkill: planningSkillObserved ? planning!.revision : null, trial, checks: result.structuralChecks, reviewRetries: observations.length ? observations.length - 1 : null };
}

export async function replayReviewPair(template: string, { workflowText, skills, planningSkill }: ReviewSnapshot) {
  const loaded = await loadEvalCaseFile(path.join(bundledEvalCorpusDir(), "code-feature/review-check-evidence.json"));
  if (!loaded.ok) throw new Error(`Invalid review fixture: ${loaded.errors.join(", ")}`);
  await ensureHarnessRepository(template);
  const release = path.join(template, "agentkit-snapshot");
  const plugin = skills.find(skill => skill.source === "agentkit");
  if (plugin?.source === "agentkit") {
    await mkdir(path.join(release, "skills"), { recursive: true });
    await mkdir(path.join(release, ".codex-plugin"), { recursive: true });
    await writeFile(path.join(release, ".codex-plugin/plugin.json"), JSON.stringify({ name: "agentkit", version: plugin.version, skills: "./skills/" }));
  }
  for (const skill of skills) {
    if (skill.source === "mission-control") continue;
    const { name, content } = skill;
    if (skill.source === "agentkit" && skill.version !== plugin?.version) {
      throw new Error("Cannot replay a mixed AgentKit release.");
    }
    const dir = skill.source === "agentkit" ? path.join(release, "skills", parseAgentKitId(skill.sourceId).id) : path.join(template, "skills", name);
    for (const { file, content: reference } of skill.references) {
      await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
      await writeFile(path.join(dir, file), reference);
    }
    const file = path.join(dir, skill.source === "agentkit" ? parseAgentKitId(skill.sourceId).file : "SKILL.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  const file = path.join(template, "workflows/code-feature.yml");
  const doc = parseDocument(workflowText);
  if (doc.errors.length) throw doc.errors[0];
  const baseline = validateWorkflow(doc.toJS());
  if (baseline.id !== loaded.case.workflowId || baseline.steps["review"]?.kind !== "review") {
    throw new Error("The selected fixture requires a Code Feature review step.");
  }
  if (!planningSkill && baseline.steps["review"].reviewCheckEvidence) throw new Error("Recorded check evidence is already enabled.");
  await writeFile(file, workflowText);
  const pairId = randomUUID();
  const base = await runTrial(template, baseline, loaded.case, pairId, skills);
  if (planningSkill) doc.setIn(["steps", "plan", "skill"], planningSkill);
  else doc.setIn(["steps", "review", "review_check_evidence"], "recorded");
  const candidate = validateWorkflow(doc.toJS());
  await writeFile(file, doc.toString());
  const next = await runTrial(template, candidate, loaded.case, pairId, skills);
  return { base, next, pairId, source: loaded.case.provenance.source, caseId: loaded.case.id };
}

export type ReviewPair = Awaited<ReturnType<typeof replayReviewPair>>;
