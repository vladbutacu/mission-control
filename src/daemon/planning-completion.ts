import { parseAssessment, type Assessment } from "../core/agents/assessment.ts";
import { unwrapPlanContent } from "../core/prompts/plan-markers.ts";
import { asRecord } from "../core/infra/record.ts";
import { mergeInvestigationPlanIntoDescription } from "../core/prompts/investigation.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import { advanceTaskWorkflowStep, markTaskBlocked, markTaskPaused, patchTaskExecution, updateTask } from "../core/tasks/tasks.ts";
import type { HarnessRun, HarnessTask, ToolId, WorkflowRun } from "../core/types.ts";
import { effectiveStepNeedsApproval, parseReviewRecommendation, textOrNull, usesStructuredExecution, type ReviewRecommendation } from "../core/workflows/review-policy.ts";
import { extractFinalPlan, normalizeReplyForPlanExtraction } from "../core/workflows/prompts.ts";
import { advanceWorkflowStep, getCurrentStep } from "../core/workflows/run.ts";
import type { WorkflowDefinition } from "../core/workflows/types.ts";
import { captureLessonFromReply } from "../memory/auto-capture.ts";
import { applySteeringReceipts } from "../runtime/steering.ts";
import { now, type TurnSummary } from "./types.ts";

const INVALID_REVIEW_RECOMMENDATION = "The planner returned an invalid review recommendation.";

type PlanOutcome = {
  assessment?: Assessment;
  kind: "plan";
  content: string;
  references: string[];
  scope?: "unchanged" | "changed";
  openDecision?: string | null;
  recommendation?: ReviewRecommendation;
  invalidRecommendation?: true;
};

type PlanningOutcome =
  | PlanOutcome
  | { kind: "question" | "failure" | "interrupted"; text: string }
  | { kind: "missing" };

function parseStructuredOutcome(reply: string): PlanningOutcome | undefined {
  const json = reply.match(/^```json\s*([\s\S]*?)```\s*$/i)?.[1] ?? reply;
  if (!json.trimStart().startsWith("{")) return undefined;
  try {
    const doc = asRecord(JSON.parse(json), "Planning outcome", { orNull: true });
    if (!doc?.["outcome"]) return undefined;
    const kind = doc["outcome"];
    if (kind === "question" || kind === "failure" || kind === "interrupted") {
      const text = textOrNull(doc["text"]);
      return text ? { kind, text } : { kind: "missing" };
    }
    const rawContent = textOrNull(doc["content"]);
    const content = rawContent ? unwrapPlanContent(rawContent) || null : null;
    const references = doc["references"];
    const scope = doc["scope"];
    const openDecision = textOrNull(doc["openDecision"]);
    const assessment = parseAssessment(doc["assessment"]);
    const rawRecommendation = doc["reviewRecommendation"];
    let recommendation = parseReviewRecommendation(rawRecommendation);
    const invalidRecommendation = rawRecommendation != null && !recommendation;
    if (kind !== "plan" || !content || !Array.isArray(references) || references.length === 0 ||
        !references.every((reference: unknown) => textOrNull(reference)) ||
        (scope !== "unchanged" && scope !== "changed") ||
        (doc["openDecision"] !== null && !openDecision) ||
        (scope === "changed" && !openDecision)) return { kind: "missing" };
    if (invalidRecommendation) {
      const rejected = asRecord(rawRecommendation, "Review recommendation", { orNull: true });
      recommendation = {
        mode: "plan_and_final",
        reason: INVALID_REVIEW_RECOMMENDATION,
        openDecision: textOrNull(rejected?.["openDecision"]),
        uncertainty: textOrNull(rejected?.["uncertainty"])
      };
    }
    return {
      ...(assessment ? { assessment } : {}),
      kind: "plan", content, references: references.map((reference: string) => reference.trim()), scope, openDecision,
      ...(recommendation ? { recommendation } : {}),
      ...(invalidRecommendation ? { invalidRecommendation: true } : {})
    };
  } catch {
    return { kind: "missing" };
  }
}

export function parsePlanningOutcome(replyBody: string, agent?: ToolId): PlanningOutcome {
  const structured = parseStructuredOutcome(replyBody.trim());
  if (structured) return structured;
  const normalized = normalizeReplyForPlanExtraction(replyBody, agent);
  const content = extractFinalPlan(normalized);
  if (content) return { kind: "plan", content, references: [] };
  return { kind: "missing" };
}

interface PlanningCompletion {
  root: string;
  task: HarnessTask;
  workflow: WorkflowDefinition;
  run: HarnessRun;
  stepId: string;
  replyBody: string;
  turnSucceeded: boolean;
  isAborted: boolean;
  interactiveDone: boolean;
  blockedReason?: string;
  baseUpdates: Partial<HarnessTask>;
  completedAt: string;
  steeringReceipts?: Map<string, string>;
}

function advanceWithPlan(context: PlanningCompletion, run: WorkflowRun, plan: PlanOutcome): WorkflowRun {
  const { workflow, stepId, completedAt } = context;
  const version = (run.planArtifacts?.at(-1)?.version ?? 0) + 1;
  const artifact = {
    version,
    content: plan.content,
    references: plan.references,
    runId: context.run.id,
    stepId,
    createdAt: completedAt
  };
  let next = advanceWorkflowStep(workflow, {
    ...run,
    planArtifacts: [...(run.planArtifacts ?? []), artifact]
  }, undefined, stepId).run;
  const policy = next.reviewPolicy;
  if (policy?.planningStepId !== stepId) return next;

  const resolvedByInvestigation = policy.mode === "investigate" && !policy.openDecision &&
    !policy.uncertainty && plan.recommendation?.mode === "final_only";
  const canProceedWithoutReview = !run.executionContract && !policy.mandatory && (policy.mode === "final_only" || resolvedByInvestigation) &&
    plan.scope === "unchanged" && plan.openDecision === null &&
    (!plan.recommendation || plan.recommendation.mode === "final_only");
  if (canProceedWithoutReview) {
    if (resolvedByInvestigation && plan.recommendation) {
      next = { ...next, reviewPolicy: {
        ...policy, ...plan.recommendation, revision: policy.revision + 1, source: "investigation"
      } };
    }
    const gate = getCurrentStep(workflow, next);
    if (gate.id === policy.gateStepId && gate.agent === "none" && !effectiveStepNeedsApproval(gate, next)) {
      return advanceWorkflowStep(workflow, next).run;
    }
    return next;
  }
  if (policy.mode !== "plan_and_final" || plan.scope === "changed" || plan.openDecision || plan.invalidRecommendation) {
    next = { ...next, reviewPolicy: {
      ...policy,
      revision: policy.revision + 1,
      mode: "plan_and_final",
      source: "investigation",
      openDecision: plan.openDecision ?? plan.recommendation?.openDecision ?? policy.openDecision,
      uncertainty: plan.recommendation?.uncertainty ?? policy.uncertainty,
      reason: plan.scope === "changed" ? "Investigation found a change in scope."
        : plan.invalidRecommendation ? INVALID_REVIEW_RECOMMENDATION : "The plan requires an operator decision."
    } };
  }
  if (policy.reviewStepId) return next;
  return withPendingPlanDecision(next, version, completedAt);
}

export function withPendingPlanDecision(run: WorkflowRun, version: number, completedAt: string): WorkflowRun {
  const policy = run.reviewPolicy!;
  return {
    ...run,
    ...(run.planDecision ? { planDecisionHistory: [...(run.planDecisionHistory ?? []), run.planDecision] } : {}),
    planDecision: {
      version,
      policyRevision: policy.revision,
      reason: policy.reason,
      openDecision: policy.openDecision,
      status: "pending",
      createdAt: completedAt
    }
  };
}

async function completeStructuredPlanning(context: PlanningCompletion, outcome: PlanningOutcome): Promise<HarnessTask> {
  const { root, task, stepId, run, baseUpdates, completedAt } = context;
  return updateTask(root, task.id, (current) => {
    const active = current.workflowRun;
    if (!active || current.resolution || current.pausedAt || current.runId !== run.id ||
        getCurrentStep(context.workflow, active).id !== stepId ||
        active.lastPlanningRunId === run.id ||
        active.planArtifacts?.some((artifact) => artifact.runId === run.id)) return current;
    const { planQuestion: _question, ...previous } = active;
    const workflowRun = { ...previous, lastPlanningRunId: run.id };
    const { currentActivity: _activity, blockedReason: _blocked, completedAt: _completed, ...rest } = current;
    const next = { ...rest, ...baseUpdates, updatedAt: now() };
    if (outcome.kind === "plan") {
      const accepted = context.steeringReceipts ? applySteeringReceipts(next, run.id, context.steeringReceipts) : next;
      return { ...accepted, ...(outcome.assessment ? { assessment: outcome.assessment } : {}), workflowRun: advanceWithPlan(context, { ...workflowRun, planRepairAttempts: 0 }, outcome) };
    }
    if (outcome.kind === "question") {
      return { ...next, workflowRun: { ...workflowRun, planQuestion: outcome.text, planRepairAttempts: 0 } };
    }
    if (outcome.kind === "failure") return { ...next, workflowRun, blockedReason: outcome.text, completedAt };
    if (outcome.kind === "interrupted") {
      return { ...next, workflowRun, interruptedAt: completedAt, blockedReason: outcome.text };
    }
    const attempts = (workflowRun.planRepairAttempts ?? 0) + 1;
    return {
      ...next,
      workflowRun: { ...workflowRun, planRepairAttempts: attempts },
      ...(attempts >= 2 ? { blockedReason: "Planning did not produce a valid plan or blocking question after two attempts." } : {})
    };
  });
}

export async function completePlanningTurn(context: PlanningCompletion): Promise<TurnSummary> {
  const { root, task, run, replyBody, turnSucceeded, isAborted, interactiveDone, baseUpdates, completedAt } = context;
  const clear: Array<keyof HarnessTask> = ["currentActivity"];
  let updated: HarnessTask;
  if (isAborted) {
    updated = await markTaskPaused(root, task.id, { ...baseUpdates, blockedReason: context.blockedReason ?? "Stopped by operator" });
  } else if (!turnSucceeded) {
    updated = await markTaskBlocked(root, task.id, context.blockedReason ?? "Turn failed", { ...baseUpdates, completedAt });
  } else if (usesStructuredExecution(task.workflowRun)) {
    updated = await completeStructuredPlanning(context, parsePlanningOutcome(replyBody, run.agent));
  } else {
    const plan = extractFinalPlan(normalizeReplyForPlanExtraction(replyBody, run.agent));
    if (plan) await advanceTaskWorkflowStep(root, task.id);
    const description = mergeInvestigationPlanIntoDescription(task.description, plan);
    updated = await patchTaskExecution(root, task.id, {
      blockedReason: interactiveDone && !plan ? "This step requires a plan artifact before advancing." : null
    }, { ...baseUpdates, ...(description !== undefined ? { description } : {}) }, { clear });
  }
  void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
  return { runId: run.id, execution: deriveExecution(updated) };
}
