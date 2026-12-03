import { useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { onEnterSubmit } from "@ui/shell/dom.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { getActiveStepIds, taskIsRunning } from "@ui/app/task-status.js";
import { resolvedStepAgent } from "@ui/app/state.js";
import { errorToast } from "@ui/overlays/toast.js";
import { TaskMessagesThread } from "../../thread.js";
import { messagesForStep } from "../step-messages.js";
import { AttachmentInput } from "@ui/shared/components/attachments.js";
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

function stepLabel(stepId: string): string {
  return stepId.replace(/_/g, " ");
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
  onDraftChange
}: {
  task: HarnessTask;
  stepId: string;
  draft: string;
  onDraftChange: (value: string) => void;
}) {
  const [attachments, setAttachments] = useState<HarnessAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [requiresPlanReview, setRequiresPlanReview] = useState(false);
  const [pendingCommand, setPendingCommand] = useState<{ runId: string; body: string; id: string } | null>(null);
  const messages = messagesForStep(task.messages ?? [], stepId);
  const isRunning = taskIsRunning(task);
  const isActive = getActiveStepIds(task).includes(stepId);
  const attempt = task.activeSteeringAttempt;
  const steerable = Boolean(attempt && attempt.stepId === stepId && (attempt.phase === "open" || attempt.phase === "settling"));
  const steeringCommands = (task.steeringCommands ?? []).filter((command) => command.stepId === stepId);

  async function postMessage(): Promise<void> {
    const text = draft.trim();
    if (!text || uploading || (!isActive && !steerable)) return;
    const commandId = steerable && attempt
      ? pendingCommand?.runId === attempt.runId && pendingCommand.body === text
        ? pendingCommand.id
        : crypto.randomUUID().toLowerCase()
      : undefined;
    if (commandId && attempt) setPendingCommand({ runId: attempt.runId, body: text, id: commandId });
    const requestBody = {
      ...stepChatSubmission(task, stepId, text, commandId, requiresPlanReview).requestBody,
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

  const recipient = resolvedStepAgent(task, stepId) ?? "agent";
  const canPlanChange = steerable && Boolean(task.workflowRun?.reviewPolicy);
  const planChange = canPlanChange && requiresPlanReview;

  return (
    <section class="wf-step-discuss" aria-label="Step conversation">
      <header class="wf-step-discuss-head">
        <h4 class="wf-sec-title">Step conversation</h4>
        {isActive || steerable ? (
          <span class="muted">{`To ${recipient} · ${stepLabel(stepId)}`}</span>
        ) : null}
      </header>

      <div class="wf-step-chat" tabIndex={0} aria-label="Messages for this step">
        <TaskMessagesThread
          task={task}
          messages={messages}
          emptyMessage="No conversation for this step yet."
          showRunning={false}
        />
        {isRunning && isActive ? (
          <div class="wf-step-running">
            <span class="dot" aria-hidden="true" />
            {`${recipient} is running this turn${
              task.currentActivity ? ` — ${task.currentActivity}` : ""
            }…`}
          </div>
        ) : null}
      </div>

      {steeringCommands.length ? (
        <ul class="wf-steering-receipts" aria-label="Corrections sent to the active attempt">
          {steeringCommands.map((command) => (
            <li key={command.id}>
              <span>{command.status === "acknowledged" ? "Correction acknowledged" : command.status === "sent" ? "Correction sent to process" : "Correction queued"}</span>
              {command.receipt?.evidence ? <span class="muted">{command.receipt.evidence}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}

      {isActive || steerable ? (
        <form
          class={`wf-step-composer${planChange ? " is-plan-change" : ""}`}
          onSubmit={(event) => {
            event.preventDefault();
            void postMessage();
          }}
        >
          <textarea
            rows={3}
            aria-label={`Message to ${recipient} about ${stepLabel(stepId)}`}
            placeholder={`Message about ${stepLabel(stepId)}…`}
            value={draft}
            onInput={(event) => {
              onDraftChange((event.currentTarget as HTMLTextAreaElement).value);
            }}
            onKeyDown={enterSubmit}
          />
          <AttachmentInput
            value={attachments}
            onChange={setAttachments}
            source="workflow"
            onUploadingChange={setUploading}
          />
          {canPlanChange ? (
            <label class="wf-plan-scope-change">
              <input
                type="checkbox"
                checked={requiresPlanReview}
                onChange={(event) => setRequiresPlanReview((event.currentTarget as HTMLInputElement).checked)}
              />
              This changes the approved plan
            </label>
          ) : null}
          <div class="wf-step-composer-foot">
            <span class="hint">
              {planChange ? <b class="wf-plan-change-flag">Plan change · reopens plan review. </b> : null}
              {`↵ send · ⇧↵ newline`}
            </span>
            <button class="btn btn-sm btn-primary" type="submit" disabled={uploading}>
              {planChange ? "Send plan change" : "Send to agent"}
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}
