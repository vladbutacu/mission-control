import { forgeReviewIsInactive } from "../core/merge-request/review-lifecycle.ts";
import { hasActiveReviewWork, type ReviewTask } from "../core/tasks/review-identity.ts";

export function needsArtifactReview(task: ReviewTask): boolean {
  return task.resolution === "completed" && !task.mergeRequest && task.artifactHandoff?.status === "pending";
}

export function needsPlanReview(task: ReviewTask): boolean {
  return hasActiveReviewWork(task) && task.workflowRun?.planDecision?.status === "pending";
}

export function needsForgeReview(task: ReviewTask): boolean {
  return hasActiveReviewWork(task) && !forgeReviewIsInactive(task) &&
    ["ready", "changes_requested", "changes_requested_stale", "changes_requested_unverified", "unknown"]
      .some(status => task.forgeReview?.status === status);
}

export function replyOrReviewStatus(task: {
  workflowRun?: { currentStepId: string; executionPolicy?: { version: number }; planQuestion?: string;
    reviewPolicy?: { reviewStepId?: string } };
  messages?: ReadonlyArray<{ author: string }>;
  reviewState?: string;
  turnCount?: number;
}, workflow: { steps: Record<string, { kind: string }> }): "awaiting_operator" | "awaiting_review" | undefined {
  const run = task.workflowRun;
  if (!run) return undefined;
  const kind = workflow.steps[run.currentStepId]?.kind;
  const reply = run.executionPolicy?.version === 1
    ? Boolean(run.planQuestion)
    : kind === "conversation" && (task.messages ?? []).some(message => message.author === "agent");
  if (reply) return "awaiting_operator";
  if (kind === "review" && run.currentStepId !== run.reviewPolicy?.reviewStepId &&
      task.reviewState === "none" && (task.turnCount ?? 0) > 0) return "awaiting_review";
  return undefined;
}
