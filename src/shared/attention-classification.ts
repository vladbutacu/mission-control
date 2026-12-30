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
