import { MAX_STEERING_FOLLOWUPS } from "@harness/core/tasks/steering-types.ts";
import { taskIsProcessing } from "@ui/app/task-status.js";
import type { HarnessTask } from "@ui/app/types.js";

export interface RetryInfo {
  count: number;
  max: number;
  /** The retry was queued because the attempt ended without a new commit. */
  noCommit: boolean;
}

/** The follow-up the step is on, from the active steering attempt. Null on a first run. */
export function retryInfo(task: HarnessTask, stepId: string | null | undefined): RetryInfo | null {
  const attempt = task.activeSteeringAttempt;
  if (!stepId || task.workflowRun?.currentStepId !== stepId || attempt?.stepId !== stepId ||
      attempt.runId !== task.runId || attempt.followups < 1 || taskIsProcessing(task)) return null;
  if (attempt.phase === "finished" && !task.blockedReason) return null;
  return {
    count: attempt.followups,
    max: MAX_STEERING_FOLLOWUPS,
    noCommit: /new revision/i.test(attempt.repairReason ?? "")
  };
}

/** "Retry 1 of 2 · no commit yet". */
export function retryLabel(info: RetryInfo): string {
  return `Retry ${info.count} of ${info.max}${info.noCommit ? " · no commit yet" : ""}`;
}

/** ", retry 1 of 2" for the state line, or an empty string. */
export function retryCount(task: HarnessTask, stepId: string | null | undefined): string {
  const info = retryInfo(task, stepId);
  return info ? `, retry ${info.count} of ${info.max}` : "";
}
