export interface ReviewRemediation {
  authorStepId: string;
  reviewStepId: string;
  findings: string;
  reviewedRevision?: string;
  automaticReworks?: number;
}

export const MAX_AUTOMATIC_REWORKS = 2;
export const REVIEW_REWORK_PAUSED = "Review needs a decision after two automatic rework passes.";

export function reviewReworkIsPaused(task: {
  blockedReason?: string;
  resolution?: string;
  reviewRemediation?: ReviewRemediation;
  workflowRun?: { currentStepId: string };
}): boolean {
  return !task.resolution && task.blockedReason === REVIEW_REWORK_PAUSED &&
    Boolean(task.reviewRemediation && task.reviewRemediation.reviewStepId === task.workflowRun?.currentStepId);
}
