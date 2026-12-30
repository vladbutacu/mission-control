import type { ExecutionContract } from "./execution-contract.ts";
import { asRecord } from "../infra/record.ts";
import type { HarnessMessage, WorkflowRun } from "../types.ts";
import type { WorkflowDefinition, WorkflowStep } from "./types.ts";
import { stepIsReadOnlyInvestigation } from "./graph.ts";

type ReviewMode = "final_only" | "plan_and_final" | "investigate";
export type ReviewPreference = "auto" | "plan_and_final";

export interface ReviewRecommendation {
  mode: ReviewMode;
  reason: string;
  openDecision: string | null;
  uncertainty: string | null;
}

export interface ReviewPolicy extends ReviewRecommendation {
  source: "intake" | "operator" | "default" | "investigation" | "workflow";
  mandatory: boolean;
  revision: number;
  gateStepId: string;
  reviewStepId?: string;
  implementationStepId: string;
  planningStepId: string;
}

export interface ExecutionPolicy {
  version: 1;
  reviewPreference: ReviewPreference;
  recommendation?: ReviewRecommendation;
}

export interface PlanArtifact {
  version: number;
  content: string;
  runId: string;
  stepId: string;
  createdAt: string;
  references: string[];
}

export interface PlanDecision {
  version: number;
  policyRevision: number;
  contractKey?: string;
  reason: string;
  openDecision: string | null;
  status: "pending" | "approved" | "changes_requested";
  createdAt: string;
  resolvedAt?: string;
  feedback?: string;
}

export interface PlanReviewResult {
  version: number;
  runId: string;
  verdict: "approved" | "changes_requested";
  findings: string;
  findingsKey?: string;
}

export function hasPassedPlanReview(run: Pick<WorkflowRun, "reviewPolicy" | "planReviews">, version: number): boolean {
  if (!run.reviewPolicy?.reviewStepId) return true;
  return run.planReviews?.filter((review) => review.version === version).at(-1)?.verdict === "approved";
}

export function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

export function parseReviewRecommendation(value: unknown): ReviewRecommendation | null {
  const record = asRecord(value, "reviewRecommendation", { orNull: true });
  if (!record) return null;
  const { mode, reason, uncertainty, openDecision } = record;
  if (mode !== "final_only" && mode !== "plan_and_final" && mode !== "investigate") return null;
  const details = textOrNull(reason);
  const uncertaintyText = textOrNull(uncertainty);
  const decisionText = textOrNull(openDecision);
  if (!details || (uncertainty !== null && !uncertaintyText) || (openDecision !== null && !decisionText)) return null;
  if (mode === "final_only" && (uncertaintyText || decisionText)) return null;
  return { mode, reason: details, uncertainty: uncertaintyText, openDecision: decisionText };
}

export function parseReviewPreference(value: unknown): ReviewPreference | undefined {
  if (value === undefined) return undefined;
  if (value === "auto" || value === "plan_and_final") return value;
  throw new Error('Review preference must be "auto" or "plan_and_final".');
}

export function resolveReviewPolicy(
  workflow: WorkflowDefinition,
  execution: ExecutionPolicy
): ReviewPolicy | undefined {
  const steps = workflow.planReview;
  if (!steps) {
    if (execution.reviewPreference === "plan_and_final" || execution.recommendation?.mode === "plan_and_final") {
      throw new Error(`${workflow.name} does not declare a plan review step.`);
    }
    return undefined;
  }
  const { reviewPreference, recommendation } = execution;
  const mandatory = workflow.steps[steps.gateStepId]?.approval === "required" ||
    workflow.steps[steps.implementationStepId]?.approval === "required";
  const base = {
    ...steps,
    revision: 1,
    mandatory,
    openDecision: recommendation?.openDecision ?? null,
    uncertainty: recommendation?.uncertainty ?? null
  };
  if (mandatory) {
    return { ...base, mode: "plan_and_final", source: "workflow", reason: "The workflow requires plan review." };
  }
  if (reviewPreference === "plan_and_final") {
    return { ...base, mode: "plan_and_final", source: "operator", reason: "The operator requested plan review." };
  }
  if (recommendation) return { ...base, ...recommendation, source: "intake" };
  return { ...base, mode: "investigate", source: "default",
    reason: "No validated review recommendation was supplied.", openDecision: null, uncertainty: null };
}

export function usesStructuredExecution(run?: Pick<WorkflowRun, "executionPolicy">): boolean {
  return run?.executionPolicy?.version === 1;
}

export function isWorkflowPlanningStep(
  step: Pick<WorkflowStep, "id" | "kind" | "modifiesRepo">,
  run?: WorkflowRun
): boolean {
  return step.kind === "conversation" || stepIsReadOnlyInvestigation(step) ||
    run?.reviewPolicy?.planningStepId === step.id;
}

export function isVersionedPlanStep(run: Pick<WorkflowRun, "reviewPolicy">, stepId: string): boolean {
  return run.reviewPolicy?.gateStepId === stepId || run.reviewPolicy?.implementationStepId === stepId;
}

export function reviewPlanArtifact(run?: Pick<WorkflowRun, "reviewPolicy" | "planArtifacts">): PlanArtifact | undefined {
  const planningStepId = run?.reviewPolicy?.planningStepId;
  return planningStepId === undefined
    ? undefined : run?.planArtifacts?.filter((artifact) => artifact.stepId === planningStepId).at(-1);
}

export function contractKey(contract: ExecutionContract): string {
  return JSON.stringify(contract);
}

export function effectiveStepNeedsApproval(
  step: { id: string; approval: string; approvalFallback?: "none" | "required" },
  run: Pick<WorkflowRun, "reviewPolicy" | "planArtifacts" | "planDecision" | "planReviews" | "executionContract"> & {
    stepApprovals: Record<string, { status: string }>;
  }
): boolean {
  if (run.stepApprovals[step.id]?.status === "pending") return true;
  const policy = run.reviewPolicy;
  if (!policy || !isVersionedPlanStep(run, step.id)) {
    const required = step.approval === "required" ||
      (step.approval === "discretionary" && step.approvalFallback !== "none");
    return required && run.stepApprovals[step.id]?.status !== "approved";
  }
  const artifact = reviewPlanArtifact(run);
  if (!artifact || !hasPassedPlanReview(run, artifact.version)) return true;
  if (!run.executionContract && !policy.mandatory && step.approval !== "required" && policy.mode === "final_only") return false;
  return run.planDecision?.version !== artifact.version || run.planDecision?.status !== "approved" ||
    run.planDecision.policyRevision !== policy.revision ||
    run.planDecision.contractKey !== (run.executionContract ? contractKey(run.executionContract) : undefined);
}

export function hasOperatorReplySinceLastAgentTurn(task: {
  messages?: Pick<HarnessMessage, "author" | "stepId" | "body">[];
  workflowRun?: Pick<WorkflowRun, "planQuestion" | "currentStepId">;
}): boolean {
  const messages = task.messages ?? [];
  const question = task.workflowRun?.planQuestion;
  let replied = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.author === "agent" || (question && message.author === "system" &&
        message.stepId === task.workflowRun?.currentStepId && message.body.endsWith(question))) return replied;
    if (message.author === "operator") replied = true;
  }
  return false;
}
