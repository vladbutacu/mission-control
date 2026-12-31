import { hasOperatorReplySinceLastAgentTurn } from "../../../../core/workflows/review-policy.ts";
import { mergeWasConfirmed } from "../../../../core/merge-request/review-lifecycle.ts";
import { reviewReworkIsPaused } from "../../../../core/review/rework.ts";
import { liveness, stepRunForStep, ui, workflowForTask } from "@ui/app/state.js";
import { planWasRevised, taskIsProcessing, taskIsRunning, uiLegacyStatus } from "@ui/app/task-status.js";
import { getPrimaryAction, type PrimaryActionSpec } from "@ui/shared/components/task-actions.js";
import type { AttentionKind } from "@ui/shared/attention.js";
import type { HarnessTask } from "@ui/app/types.js";
import type { RoutingDecisionView } from "../../../../core/runs/routing-decision.ts";

import { formatBlockedReason } from "./blocked-reason.js";
import { retryCount } from "./retry.js";
import { isPlanDecisionPending } from "./workflow/panel/step-state.js";
import { messagesForStep } from "./workflow/step-messages.js";

const reviewPauseDetails = {
  unchanged: "The reviewed files have not changed.",
  cycle: "The files match an earlier review.",
  repeated: "The reviewer raised only previously reported issues.",
  unverified: "Mission Control could not verify progress since the last review."
};

/** Tint of the header band. One per state, always shown with its word. */
export type SignalTone = "run" | "need" | "bad" | "ok" | "idle";

/** Which action set the band shows. Each mode has exactly one primary (or none). */
export type SignalMode =
  | "plan"
  | "review-rework"
  | "quota"
  | "failed"
  | "interactive"
  | "deliverable"
  | "action"
  | "none";

export interface TicketSignal {
  tone: SignalTone;
  /** Colour and icon of the header state, shared with Home and the top bar. */
  attn: AttentionKind;
  word: string;
  headline: string;
  detail: string;
  mode: SignalMode;
  /** The one action button the band offers in "action" mode (or a secondary in others). */
  action: PrimaryActionSpec | null;
  /** When true the action is the filled primary; otherwise it renders outlined. */
  actionIsPrimary: boolean;
  handoffAction?: { label: string; url: string };
}

function handoffSignal(task: HarnessTask, feedbackOnly = false): TicketSignal | null {
  const request = task.mergeRequest;
  if (!request || (feedbackOnly && (request.state === "closed" || mergeWasConfirmed(request)))) return null;
  const base = { mode: "none", action: null, actionIsPrimary: false } as const;
  const label = request.provider === "github" ? "PR" : "MR";
  if (mergeWasConfirmed(request)) {
    return { ...base, tone: "ok", attn: "merge", word: "Merged", headline: "Merged successfully", detail: "" };
  }
  if (request.state === "closed") {
    return { ...base, tone: "need", attn: "review", word: "Closed", headline: label + " closed without merging",
      detail: "", handoffAction: { label: "Decide next steps", url: request.url } };
  }
  const review = matchingReview(task);
  if (review?.status === "changes_requested" && review.changesRequested?.revisionAttested &&
      review.headRevision && review.changesRequested.revision === review.headRevision) {
    return { ...base, tone: "need", attn: "review", word: "Needs you", headline: "Changes requested",
      detail: "", handoffAction: { label: "Address feedback", url: request.url } };
  }
  if (feedbackOnly) return null;
  if ((!task.forgeReview && request.state === "open") || (review?.status === "ready" && review.headRevision)) {
    return { ...base, tone: "need", attn: "review", word: "Needs you", headline: "Ready for your review",
      detail: "", handoffAction: { label: "Review " + label, url: request.url } };
  }
  return { ...base, tone: "idle", attn: "idle", word: "Unverified", headline: label + " status unverified",
    detail: "", handoffAction: { label: "View " + label, url: request.url } };
}

function matchingReview(task: HarnessTask): HarnessTask["forgeReview"] {
  const request = task.mergeRequest;
  const review = task.forgeReview;
  if (!request || !review || review.provider !== request.provider || review.number !== request.number ||
      review.url !== request.url || review.draft !== false || review.lastError ||
      (task.validatedAuthorRevision && task.validatedAuthorRevision.revision !== review.headRevision)) return undefined;
  return review;
}

export function stepLabel(stepId: string | null | undefined): string {
  if (!stepId) return "This step";
  const text = stepId.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Name of the agent receiving a message, when the live run or route identifies it. */
export function recipientName(task: HarnessTask, stepId: string, routing?: RoutingDecisionView | null): string | undefined {
  const run = stepRunForStep(task, stepId);
  const id = run?.status === "running" ? run.agent : routing?.decision?.harness;
  return id === undefined ? undefined : ui.data?.agents?.find((agent) => agent.id === id)?.displayName ?? id;
}

function hasInteractiveSession(task: HarnessTask): boolean {
  return (ui.data?.interactiveSessions ?? []).some((session) => session.taskId === task.id && session.terminalSessionId);
}

/**
 * The one signal for the ticket header. Order matters: an open decision beats
 * a blocked route, which beats a failure, which beats a running agent.
 */
export function ticketSignal(task: HarnessTask, routing?: RoutingDecisionView | null): TicketSignal {
  const stepId = task.workflowRun?.currentStepId ?? null;
  const step = stepLabel(stepId);
  const spec = getPrimaryAction(task);
  const status = uiLegacyStatus(task);
  const base = { action: null, actionIsPrimary: false } as const;

  if (task.resolution) {
    const cancelled = task.resolution === "cancelled";
    const handoffSignalForTask = !cancelled && handoffSignal(task);
    if (handoffSignalForTask) return handoffSignalForTask;
    const handoff = task.artifactHandoff;
    if (!cancelled && handoff?.status === "pending" && !task.mergeRequest) {
      return {
        ...base, tone: "need", attn: "review", word: "Needs you", mode: "deliverable",
        headline: "Review the deliverable",
        detail: "Read it on the right, then acknowledge it."
      };
    }
    return {
      tone: cancelled ? "idle" : "ok",
      attn: cancelled ? "idle" : "merge",
      word: cancelled ? "Cancelled" : "Finished",
      headline: "Nothing needed from you",
      detail: `Resolution: ${task.resolution.replace(/_/g, " ")}.`,
      mode: "action", action: spec, actionIsPrimary: false
    };
  }

  if (stepId && isPlanDecisionPending(task, stepId)) {
    return {
      ...base, tone: "need", attn: "plan", word: "Needs you", mode: "plan",
      headline: planWasRevised(task) ? "Approve the revised plan" : "Approve the plan",
      detail: "Read the plan, then approve it or ask for changes."
    };
  }

  if (task.comparisonFingerprint && spec?.action === "approve") {
    return {
      tone: "need", attn: "plan", word: "Needs you", headline: "Review the proposed workflow change",
      detail: "Open Request and details for the evidence and rollback. Approval records your decision.",
      mode: "action", action: spec, actionIsPrimary: true
    };
  }

  if (routing?.blocked && stepId) {
    return {
      ...base, tone: "need", attn: "degraded", word: "Needs you", mode: "quota",
      headline: "No eligible agent can run this step",
      detail: `${routing.blocked.reason} Pick a model to continue now, or resume once the limit resets.`
    };
  }

  if (reviewReworkIsPaused(task)) {
    const reason = task.reviewRemediation?.pauseReason;
    return {
      ...base, tone: "need", attn: "review", word: "Needs you", mode: "review-rework",
      headline: "Review needs a decision",
      detail: reason ? reviewPauseDetails[reason] : "Check the remaining findings before continuing implementation or revising the plan.",
      action: spec, actionIsPrimary: true
    };
  }

  if (task.blockedReason) {
    const formatted = formatBlockedReason(task.blockedReason);
    return {
      ...base, tone: "bad", attn: "blocked", word: "Failed", mode: "failed",
      headline: `${step} stopped: ${formatted.message}`,
      detail: formatted.hint ?? "Retry the step, or retry with a different agent."
    };
  }

  if (taskIsProcessing(task)) {
    const workflow = workflowForTask(task);
    const current = stepId ? workflow?.steps[stepId] : undefined;
    const submission = task.branch && task.repoPath && current?.kind === "agent_turn" &&
      (current.modifiesRepo ?? current.skill === "pr-driven-execution");
    const localReview = Boolean(stepId && workflow?.reviewBeforePush?.authorStepId === stepId);
    return {
      ...base, tone: "run", attn: "running", word: "Processing", mode: "none",
      headline: submission ? "Mission Control is checking the submission" : "Mission Control is processing the result",
      detail: submission
        ? localReview
          ? "The agent finished. Mission Control runs project checks before creating a local commit for review."
          : "The agent finished. Mission Control runs project checks before committing and pushing."
        : "The agent finished. Mission Control is validating the result."
    };
  }

  const run = task.workflowRun;
  const lastReview = run?.planReviews?.at(-1);
  const revising = run?.reviewPolicy?.planningStepId === stepId && lastReview?.verdict === "changes_requested" &&
    lastReview.version === run?.planArtifacts?.at(-1)?.version;
  if (taskIsRunning(task)) {
    const started = Boolean(task.currentActivity) ||
      (stepId ? messagesForStep(task.messages ?? [], stepId).some((m) => m.author === "agent") : false);
    const live = liveness(task);
    const interactive = hasInteractiveSession(task);
    if (live?.level === "stale") {
      return {
        tone: "need", attn: "degraded", word: "Needs you", headline: "Check the stalled run",
        detail: live.text, mode: interactive ? "interactive" : "action", action: spec, actionIsPrimary: false
      };
    }
    return {
      tone: "run",
      attn: "running",
      word: started ? "Running" : "Starting",
      headline: interactive ? "Mark the turn done when you are finished"
        : revising ? "Revising the plan"
        : stepId && task.reviewRemediation?.authorStepId === stepId ? "Addressing review feedback"
        : stepId && task.reviewRemediation?.reviewStepId === stepId ? "Reviewing the revised implementation"
        : "Nothing needed from you",
      detail: started
        ? `${step}${retryCount(task, stepId)}: ${live?.text ?? task.currentActivity ?? "working"}.`
        : `${step} is starting. The agent has not reported anything yet.`,
      mode: interactive ? "interactive" : "action",
      action: spec,
      actionIsPrimary: false
    };
  }

  if (status === "paused" || status === "interrupted") {
    return {
      tone: "need", attn: "idle", word: "Paused", headline: `${step} is paused`,
      detail: "Resume to continue from where it stopped.",
      mode: "action", action: spec, actionIsPrimary: true
    };
  }

  if (run?.planQuestion && !hasOperatorReplySinceLastAgentTurn(task)) {
    return {
      ...base, tone: "need", attn: "reply", word: "Needs your input", mode: "none",
      headline: run.planQuestion, detail: "Reply in the conversation to continue planning."
    };
  }

  if (revising || run?.planQuestion) {
    return {
      ...base, tone: "run", attn: "running", word: "Queued", mode: "none",
      headline: "Revising the plan", detail: run?.planQuestion ? "Reply received." : "The planner will address the latest review findings."
    };
  }

  if (run?.currentStepId === "handoff" || (!run && task.mergeRequest)) {
    const handoff = handoffSignal(task);
    if (handoff) return handoff;
  }

  if (spec?.action === "approve" || spec?.action === "approve-plan") {
    return {
      tone: "need", attn: "plan", word: "Needs you", headline: `${spec.label} to continue`,
      detail: `${step} waits for your approval.`,
      mode: "action", action: spec, actionIsPrimary: true
    };
  }

  if (!task.pushedAt && stepId && workflowForTask(task)?.gitPipeline?.remediationStepId === stepId) {
    const feedback = handoffSignal(task, true);
    if (feedback) return feedback;
  }

  if (status === "awaiting_operator" || status === "awaiting_review") {
    const recipient = stepId ? recipientName(task, stepId, routing) : undefined;
    return {
      tone: "need", attn: "reply", word: "Needs you", headline: "Waiting for your reply",
      detail: recipient ? `Reply to ${recipient} in the conversation.` : "Reply in the conversation.",
      mode: "action", action: spec, actionIsPrimary: false
    };
  }

  if (status === "pushed" && task.reviewState === "approved") {
    const handoff = handoffSignal(task);
    if (handoff) return handoff;
  }

  return {
    tone: "idle", attn: "idle", word: "Ready", headline: "Not running",
    detail: spec ? `${spec.label} to start ${step.toLowerCase()}.` : "Nothing to do here yet.",
    mode: "action", action: spec, actionIsPrimary: Boolean(spec && spec.tone === "primary")
  };
}
