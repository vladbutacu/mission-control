import { isStepActive } from "@ui/app/state.js";
import { taskIsRunning, uiLegacyStatus } from "@ui/app/task-status.js";
import type { HarnessTask } from "@ui/app/types.js";

import { messagesForStep } from "../step-messages.js";

export type StepSessionKind =
  | "review"
  | "approval"
  | "blocked"
  | "reply"
  | "starting"
  | "running"
  | "idle";

export interface StepSession {
  kind: StepSessionKind;
  /** True when the operator has to do something on this step. */
  needsAction: boolean;
  label: string;
  /** Where the operator acts, or what they can safely ignore. */
  detail: string;
}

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

/**
 * The session state the operator reads first on the Step view. Order matters:
 * a pending decision outranks a running agent, which outranks idle.
 */
export function stepSession(
  task: HarnessTask,
  stepId: string,
  opts: { needsApproval: boolean }
): StepSession {
  if (isPlanDecisionPending(task, stepId)) {
    return {
      kind: "review",
      needsAction: true,
      label: "Waiting for your review",
      detail: "Approve the plan or request changes in the decision below."
    };
  }
  if (!isStepActive(task, stepId)) {
    return { kind: "idle", needsAction: false, label: "Not the active step", detail: "Nothing to do here." };
  }
  if (task.blockedReason) {
    return {
      kind: "blocked",
      needsAction: true,
      label: "Blocked",
      detail: "Read the reason in the conversation, then reply or retry."
    };
  }
  if (taskIsRunning(task)) {
    const started = Boolean(task.currentActivity) ||
      messagesForStep(task.messages ?? [], stepId).some((message) => message.author === "agent");
    return started
      ? { kind: "running", needsAction: false, label: "Agent is working", detail: "No action needed. You can still send a correction." }
      : { kind: "starting", needsAction: false, label: "Session starting", detail: "No action needed yet. The agent has not reported anything." };
  }
  if (opts.needsApproval) {
    return { kind: "approval", needsAction: true, label: "Waiting for your approval", detail: "Use Approve step when you are ready." };
  }
  if (uiLegacyStatus(task) === "awaiting_operator") {
    return { kind: "reply", needsAction: true, label: "Waiting for your reply", detail: "Reply in the conversation below." };
  }
  return { kind: "idle", needsAction: false, label: "Idle", detail: "The agent is not running." };
}
