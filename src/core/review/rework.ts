export interface ReviewProgress {
  revision?: string;
  content?: string;
  findings: string[];
}

export type ReviewPauseReason = "unchanged" | "cycle" | "repeated" | "unverified";

export interface ReviewRemediation {
  authorStepId: string;
  reviewStepId: string;
  findings: string;
  reviewedRevision?: string;
  automaticReworks?: number;
  progress?: ReviewProgress[];
  pauseReason?: ReviewPauseReason;
}

export const REVIEW_REWORK_PAUSED = "Review needs a decision because rework stopped making progress.";
const LEGACY_REVIEW_REWORK_PAUSED = "Review needs a decision after two automatic rework passes.";

export function decideReviewRework(
  history: ReviewProgress[], current: ReviewProgress
): "continue" | ReviewPauseReason {
  if (!current.findings.length) return "unverified";
  if (!history.length) return "continue";
  if (!current.content || !current.revision ||
      history.some(entry => !entry.content || !entry.revision || !entry.findings.length)) return "unverified";
  const previous = history.at(-1)!;
  if (current.revision === previous.revision || current.content === previous.content) return "unchanged";
  if (history.some(entry => entry.revision === current.revision || entry.content === current.content)) return "cycle";
  const seen = new Set(history.flatMap(entry => entry.findings));
  if (current.findings.every(finding => seen.has(finding))) return "repeated";
  return "continue";
}

export function reviewReworkIsPaused(task: {
  blockedReason?: string;
  resolution?: string;
  reviewRemediation?: ReviewRemediation;
  workflowRun?: { currentStepId: string };
}): boolean {
  return !task.resolution && (task.blockedReason === REVIEW_REWORK_PAUSED || task.blockedReason === LEGACY_REVIEW_REWORK_PAUSED) &&
    Boolean(task.reviewRemediation && task.reviewRemediation.reviewStepId === task.workflowRun?.currentStepId);
}
