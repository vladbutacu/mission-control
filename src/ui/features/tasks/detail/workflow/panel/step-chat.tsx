import { draftMatches, type DraftTarget } from "./draft-target.js";
import { reviewReworkIsPaused } from "../../../../../../core/review/rework.ts";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { onEnterSubmit } from "@ui/shell/dom.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { getActiveStepIds } from "@ui/app/task-status.js";
import { errorToast } from "@ui/overlays/toast.js";
import { TaskMessagesThread } from "../../thread.js";
import { recipientName, stepLabel } from "../../signal-state.js";
import { retryInfo, retryLabel } from "../../retry.js";
import { isPlanDecisionPending } from "./step-state.js";
import { messagesForStep } from "../step-messages.js";
import { AttachmentInput } from "@ui/shared/components/attachments.js";
import type { RoutingDecisionView } from "../../../../../../core/runs/routing-decision.ts";
import type { HarnessAttachment, HarnessTask } from "@ui/app/types.js";

interface StepChatSubmission {
  requestBody: {
    author: "operator";
    body: string;
    stepId: string;
    targetRunId?: string;
    commandId?: string;
    requiresPlanReview?: true;
  };
  runAfterPost: boolean;
}

export function canShowStructuredSteeringChat(task: HarnessTask, stepId: string): boolean {
  const attempt = task.activeSteeringAttempt;
  return task.workflowRun?.executionPolicy?.version === 1 &&
    attempt?.stepId === stepId &&
    (attempt.phase === "open" || attempt.phase === "settling");
}

export function stepChatSubmission(
  task: HarnessTask,
  stepId: string,
  body: string,
  commandId?: string,
  requiresPlanReview = false
): StepChatSubmission {
  const attempt = task.activeSteeringAttempt;
  const steerable = Boolean(attempt && attempt.stepId === stepId && (attempt.phase === "open" || attempt.phase === "settling"));
  const isActive = getActiveStepIds(task).includes(stepId) || steerable;
  return {
    runAfterPost: isActive,
    requestBody: {
      author: "operator",
      body,
      stepId,
      ...(steerable && attempt ? {
        targetRunId: attempt.runId,
        ...(commandId ? { commandId } : {}),
        ...(requiresPlanReview ? { requiresPlanReview: true as const } : {})
      } : {})
    }
  };
}

export function StepChat({
  task,
  stepId,
  draft,
  onDraftChange,
  draftTarget,
  currentTarget,
  onReviewDraft,
  routing,
  threadRef
}: {
  task: HarnessTask;
  stepId: string;
  draft: string;
  onDraftChange: (value: string) => void;
  draftTarget: DraftTarget | null;
  currentTarget: DraftTarget;
  onReviewDraft: () => void;
  routing?: RoutingDecisionView | null;
  /** The scrolling thread, so the workspace can keep its position across tabs. */
  threadRef?: { current: HTMLDivElement | null };
}) {
  const [attachments, setAttachments] = useState<HarnessAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [requiresPlanReview, setRequiresPlanReview] = useState(false);
  const [pendingCommand, setPendingCommand] = useState<{ runId: string; body: string; id: string } | null>(null);
  const localRef = useRef<HTMLDivElement | null>(null);
  const followingThreadRef = useRef<boolean | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const messages = messagesForStep(task.messages ?? [], stepId);
  const isActive = getActiveStepIds(task).includes(stepId);
  const attempt = task.activeSteeringAttempt;
  const steerable = Boolean(attempt && attempt.stepId === stepId && (attempt.phase === "open" || attempt.phase === "settling"));
  const steeringCommands = (task.steeringCommands ?? []).filter((command) => command.stepId === stepId);
  const recipient = recipientName(task, stepId, routing);
  const canPlanChange = steerable && Boolean(task.workflowRun?.reviewPolicy);
  const planChange = canPlanChange && requiresPlanReview;
  const atGate = isPlanDecisionPending(task, stepId);
  const retry = retryInfo(task, stepId);
  const feedback = task.reviewRemediation;
  const atHandoff = Boolean(task.mergeRequest && stepId === "handoff" &&
    task.workflowRun?.currentStepId === stepId);
  const canSend = (isActive || steerable) && !atGate && !task.resolution;
  const staleDraft = Boolean(draft && !draftMatches(draftTarget, currentTarget));

  // Open on the newest message, then follow new ones only while already at the bottom.
  useLayoutEffect(() => {
    const el = localRef.current;
    if (!el) return;
    if (followingThreadRef.current === null || followingThreadRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    followingThreadRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
  }, [stepId, messages.length]);

  async function postMessage(): Promise<void> {
    const text = draft.trim();
    if (!text || uploading || !canSend || staleDraft) return;
    const commandId = steerable && attempt
      ? pendingCommand?.runId === attempt.runId && pendingCommand.body === text
        ? pendingCommand.id
        : crypto.randomUUID().toLowerCase()
      : undefined;
    if (commandId && attempt) setPendingCommand({ runId: attempt.runId, body: text, id: commandId });
    const requestBody = {
      ...stepChatSubmission(task, stepId, text, commandId, planChange).requestBody,
      expectedRunId: task.runId ?? null,
      ...(attachments.length ? { attachmentIds: attachments.map((attachment) => attachment.id) } : {})
    };
    try {
      await api(`/api/tasks/${task.id}/messages`, {
        method: "POST",
        body: JSON.stringify(requestBody)
      });
      // Drop the draft and attachments only once the message is posted;
      // clearing earlier orphans uploaded blobs on a transient failure.
      onDraftChange("");
      setAttachments([]);
      setRequiresPlanReview(false);
      setPendingCommand(null);
      requestRefresh();
    } catch (err) {
      errorToast((err as Error).message);
      if ((err as Error).message.includes("Refresh to send a correction")) requestRefresh();
    }
  }

  const enterSubmit = onEnterSubmit(() => {
    void postMessage();
  });

  function togglePlanChange(on: boolean): void {
    setRequiresPlanReview(on);
    textRef.current?.focus();
  }

  const placeholder = atHandoff && !steerable ? "Optional message…" : planChange
    ? "What should change in the plan?"
    : `Message${recipient ? ` ${recipient}` : ""} about ${stepLabel(stepId)}…`;
  const fieldId = `tk-msg-${stepId}`;
  const readOnlyNote = atGate
    ? "To reply, use Request changes in the header."
    : task.resolution
      ? task.mergeRequest ? "This ticket is finished." : "This ticket is finished. Requeue to reopen it."
      : "You can reply when this step runs.";

  return (
    <section class="tk-main" aria-label="Conversation">
      <div
        class="tk-thread"
        tabIndex={0}
        aria-label={`Conversation for ${stepLabel(stepId)}`}
        onScroll={(event) => {
          const el = event.currentTarget;
          followingThreadRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
        }}
        ref={(el) => {
          localRef.current = el;
          if (threadRef) threadRef.current = el;
        }}
      >
        <div class="tk-thread-in">
          <TaskMessagesThread
            task={task}
            messages={messages}
            emptyMessage="No conversation for this step yet."
            showRunning={false}
          />
          {feedback && (feedback.authorStepId === stepId ||
            (feedback.reviewStepId === stepId && reviewReworkIsPaused(task))) && (
            <details class="tk-retry" key={stepId}>
              <summary><b>Reviewer requested changes</b></summary>
              <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {feedback.findings.replace(/^Reviewer requested changes:\s*/, "")}
              </div>
            </details>
          )}
          {retry ? (
            <div class={`tk-retry${retry.count >= retry.max ? " is-last" : ""}`} role="note">
              <b>{retryLabel(retry)}</b>
              {retry.noCommit ? (
                <span>
                  {`${stepLabel(stepId)} ended without a new commit. `}
                  {attempt?.phase === "open" && recipient ? `${recipient} is trying again with the same plan.` : null}
                </span>
              ) : null}
            </div>
          ) : null}
          {steeringCommands.length ? (
            <ul class="tk-receipts" aria-label="Corrections sent to the active attempt">
              {steeringCommands.map((command) => (
                <li key={command.id}>
                  <span>{command.status === "acknowledged" ? "Seen by agent" : command.status === "sent" ? "Correction sent" : "Correction queued"}</span>
                  {command.receipt?.evidence ? <span class="muted">{command.receipt.evidence}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>

      <div class="tk-cwrap">
        {canSend ? (
          <form
            class={`tk-comp${planChange ? " is-plan-change" : ""}`}
            onSubmit={(event) => {
              event.preventDefault();
              void postMessage();
            }}
          >
            {planChange ? (
              <p class="tk-pcnote" id={`${fieldId}-pc`}>
                <b>Plan change.</b> This sends the plan back to review. Work on this step waits until the new plan is approved.
              </p>
            ) : null}
            <label class="sr-only" for={fieldId}>{planChange ? "Plan change" : recipient ? `Message to ${recipient}` : "Message"}</label>
            <textarea
              id={fieldId}
              ref={textRef}
              class="input"
              rows={2}
              placeholder={placeholder}
              aria-describedby={planChange ? `${fieldId}-pc` : undefined}
              value={draft}
              onInput={(event) => {
                onDraftChange((event.currentTarget as HTMLTextAreaElement).value);
              }}
              onKeyDown={enterSubmit}
            />
            {staleDraft && <p role="status">The run changed while you were writing.
              {" "}<button class="btn btn-sm" type="button" onClick={onReviewDraft}>Use draft for current run</button>
            </p>}
            <div class="tk-cf">
              <span class="tk-cf-acts">
                <AttachmentInput
                  value={attachments}
                  onChange={setAttachments}
                  source="workflow"
                  onUploadingChange={setUploading}
                />
                {canPlanChange && !planChange ? (
                  <button class="btn btn-ghost btn-sm" type="button" onClick={() => togglePlanChange(true)}>
                    Propose a plan change
                  </button>
                ) : null}
                <span class="tk-kb" aria-hidden="true">↵ send · ⇧↵ new line</span>
              </span>
              <span class="tk-cf-acts">
                {planChange ? (
                  <button class="btn btn-ghost btn-sm" type="button" onClick={() => togglePlanChange(false)}>
                    Cancel plan change
                  </button>
                ) : null}
                <button class="btn btn-primary" type="submit" disabled={uploading || staleDraft}>
                  {atHandoff && !steerable ? "Send message" : planChange ? "Send plan change" : "Send to agent"}
                </button>
              </span>
            </div>
          </form>
        ) : (
          <p class="tk-ro">{readOnlyNote}</p>
        )}
      </div>
    </section>
  );
}
