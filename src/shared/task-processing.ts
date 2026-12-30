export function taskIsProcessing(task: {
  resolution?: string;
  blockedReason?: string;
  pausedAt?: string;
  interruptedAt?: string;
  runId?: string;
  activeSteeringAttempt?: { phase: string; runId: string; stepId: string };
  workflowRun?: {
    currentStepId: string;
    planDecision?: { status: string };
    stepApprovals: Record<string, { status: string }>;
  };
}): boolean {
  const attempt = task.activeSteeringAttempt;
  const run = task.workflowRun;
  return Boolean(!task.resolution && !task.blockedReason && !task.pausedAt && !task.interruptedAt &&
    run && run.planDecision?.status !== "pending" && run.stepApprovals[run.currentStepId]?.status !== "pending" &&
    attempt?.phase === "settling" && attempt.runId === task.runId && attempt.stepId === run.currentStepId);
}
