import type { HarnessTask } from "@ui/app/types.js";

/** A plan decision is waiting on the operator at this step's gate. */
export function isPlanDecisionPending(task: HarnessTask, stepId: string): boolean {
  const run = task.workflowRun;
  const policy = run?.reviewPolicy;
  const decision = run?.planDecision;
  if (!run || !policy || !decision) return false;
  return stepId === policy.gateStepId && run.currentStepId === policy.gateStepId &&
    decision.status === "pending" &&
    Boolean(run.planArtifacts?.some((item) => item.version === decision.version));
}

/** The plan artifact the current decision is about, if it exists. */
export function currentPlanArtifact(task: HarnessTask) {
  const run = task.workflowRun;
  const decision = run?.planDecision;
  if (!decision) return undefined;
  return run?.planArtifacts?.find((item) => item.version === decision.version);
}
