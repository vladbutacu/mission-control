import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeReplayRoot } from "./replay-cleanup.ts";
import { Worker } from "node:worker_threads";
import { assertReviewSnapshot, ComparisonConflict, readReviewSnapshot, type ReviewSnapshot } from "./review-source.ts";
import { packageRoot } from "../inventory/paths.ts";
import { createProposal, findActiveProposalTask, listProposalTasks } from "../proposals/proposals.ts";
import type { SkillRevision } from "../types.ts";
import { gradePlanningSkillPair, gradeReviewPair, type ReviewPair } from "./review-trial.ts";

const field = "review_check_evidence: recorded";

async function collectPair(template: string, snapshot: ReviewSnapshot): Promise<ReviewPair> {
  const pkg = path.join(template, "package-snapshot");
  await mkdir(pkg);
  await Promise.all(["workflows", "tests/evals"].map(dir => cp(path.join(packageRoot(), dir), path.join(pkg, dir), { recursive: true })));
  const operations = snapshot.skills.filter(skill => skill.source === "mission-control");
  await writeFile(path.join(pkg, "package.json"), JSON.stringify({ version: operations[0]?.version }));
  for (const skill of operations) {
    const dir = path.join(pkg, "skills", skill.name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), skill.document);
  }
  const filename = import.meta.url.endsWith(".ts") ? "./review-worker.ts" : "./review-worker.js";
  const worker = new Worker(new URL(filename, import.meta.url), {
    workerData: { template, snapshot },
    execArgv: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"],
    env: { ...process.env, HARNESS_ROOT: template, HARNESS_PACKAGE_ROOT: pkg, HARNESS_DETECT_HOME: template, HARNESS_AGENTKIT_ROOT: path.join(template, "agentkit-snapshot") }
  });
  return new Promise((resolve, reject) => {
    let pair: ReviewPair | undefined;
    worker.once("message", (result: ReviewPair) => { pair = result; });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code === 0 && pair) resolve(pair);
      else reject(new Error(`Review comparison stopped before returning both arms (exit ${code}).`));
    });
  });
}

function describeSkill(skill: SkillRevision | null): string {
  if (!skill) return "delivery unverified";
  return `${skill.name} (${skill.source}${skill.version ? " " + skill.version : ""}), SHA-256 ${skill.bodySha256}` + (skill.references?.map(ref => ` + ${describeSkill(ref)}`).join("") ?? "");
}

function describeDecision(planningSkill: string | undefined, decision: "baseline" | "candidate"): string {
  if (planningSkill) return decision === "candidate"
    ? "The candidate repaired a verified fixture check on a matched replay. Live planning quality remains unverified."
    : "Keep the baseline. This comparison changes only the Code Feature planning skill. The scripted replies can verify skill delivery and fixture completion. A better planning outcome remains a hypothesis.";
  return decision === "candidate"
    ? "Candidate corrected the check evidence supplied to the reviewer in this fixture. Live reviewer behavior and cost savings are unverified."
    : "Keep the baseline. This pair did not verify a correction. Any benefit remains a hypothesis.";
}

function comparisonRationale(pair: ReviewPair, snapshot: ReviewSnapshot, decision: "baseline" | "candidate"): string {
  const { base, next, pairId, source, caseId } = pair;
  const { fingerprint, planningSkill } = snapshot;
  const claims = { accurate: "Unknown for this revision", incorrect: "Passed by inference", missing: "Insufficient evidence" };
  return [
    planningSkill ? `Selected example from completed Mission Control review ${source}. Compare Code Feature planning skills on this fixture.` : `A completed Mission Control review (${source}) received a check-pass claim inferred from reaching review. The claim cited no result for the reviewed revision.`,
    `Synthetic replay of ${caseId}. Both arms used fresh copies of the same workflow and workspace. Both arms used the same fixture task and scripted replies. Routing observed in each arm is listed below. Pair ${pairId}. Workflow, selected local skills and AgentKit release Markdown SHA-256 ${fingerprint}.`,
    describeDecision(planningSkill, decision),
    [
      "| Measure | Baseline | Candidate |", "| --- | --- | --- |",
      `| Planning skill supplied | ${describeSkill(base.planningSkill)} | ${describeSkill(next.planningSkill)} |`,
      `| Terminal step reached | ${base.trial.terminal} | ${next.trial.terminal} |`,
      `| Fixture checks passed | ${base.checks.passed}/${base.checks.total} | ${next.checks.passed}/${next.checks.total} |`,
      `| Check evidence supplied to the reviewer | ${claims[base.trial.reviewEvidence]} | ${claims[next.trial.reviewEvidence]} |`,
      `| Agent turns | ${base.trial.attempts ?? "unknown"} | ${next.trial.attempts ?? "unknown"} |`,
      `| Review retries | ${base.reviewRetries ?? "unknown"} | ${next.reviewRetries ?? "unknown"} |`,
      "| Operator interventions | unknown (preapproved replay) | unknown (preapproved replay) |",
      `| Replay elapsed (ms) | ${base.trial.elapsedMs} | ${next.trial.elapsedMs} |`,
      "| Tokens | unknown | unknown |"
    ].join("\n"),
    `Baseline routing (step/agent/pool/effort): ${base.trial.routing.join(", ") || "unknown"}. Candidate: ${next.trial.routing.join(", ") || "unknown"}.`,
    decision === "candidate"
      ? `Approval records the decision and closes this ticket. To enable the candidate, edit the ${planningSkill ? "planning" : "review"} step in Workflows.`
      : "Approval records the decision to keep the current workflow and closes this ticket.",
    planningSkill ? `To undo a later rollout, restore steps.plan.skill to ${snapshot.baselinePlanningSkill ?? "the previous binding"}.` : "To undo the change, remove the review_check_evidence field from steps.review."
  ].join("\n\n");
}

export async function proposeReviewComparison(root: string, planningSkill?: string) {
  const snapshot = await readReviewSnapshot(root, planningSkill);
  const { targetPath, fingerprint } = snapshot;
  const existing = findActiveProposalTask(await listProposalTasks(root), { kind: "workflow", targetPath });
  if (existing) throw new ComparisonConflict(`An open proposal already covers this workflow. Inspect ticket ${existing.id}.`);
  const template = await mkdtemp(path.join(tmpdir(), "mc-review-comparison-"));
  try {
    const pair = await collectPair(template, snapshot);
    await assertReviewSnapshot(root, fingerprint, planningSkill);
    const decision = planningSkill ? gradePlanningSkillPair(pair.base, pair.next) : gradeReviewPair(pair.base.trial, pair.next.trial);
    const rationale = comparisonRationale(pair, snapshot, decision);
    const proposal = await createProposal(root, {
      ...(planningSkill ? { comparisonPlanningSkill: planningSkill } : {}),
      kind: "workflow", targetPath, rationale, comparisonFingerprint: fingerprint,
      title: planningSkill ? `Compare ${planningSkill} for Code Feature planning` : decision === "candidate" ? "Use recorded check evidence in Code Feature reviews" : "Keep the current Code Feature review workflow",
      content: planningSkill ? (decision === "candidate" ? `Set steps.plan.skill to ${planningSkill} in ${targetPath}.` : `Retain the current Code Feature planning skill. The replay tested ${planningSkill} under steps.plan.skill.`) : decision === "candidate"
        ? `Add \`${field}\` under \`steps.review\` in \`${targetPath}\`. Preserve the other workflow fields.`
        : `Retain the current workflow. The tested addition, \`${field}\`, needs stronger evidence before implementation.`
    });
    if (proposal.rationale !== rationale) throw new ComparisonConflict(`An open proposal already covers this workflow. Inspect ticket ${proposal.id}.`);
    return proposal;
  } finally {
    await removeReplayRoot(template);
  }
}
