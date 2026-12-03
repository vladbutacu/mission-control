import { api } from "@ui/data/api.js";
import { useState } from "preact/hooks";
import { requestRefresh } from "@ui/data/refresh.js";
import { toast, errorToast } from "@ui/overlays/toast.js";
import { confirm } from "@ui/overlays/confirm.js";
import { taskIsRunning, uiLegacyStatus } from "@ui/app/task-status.js";
import { isStepActive, stepRunForStep, ui } from "@ui/app/state.js";
import { canShowStructuredSteeringChat, StepChat } from "./step-chat.js";
import { WorkflowEmptyState } from "./empty-state.js";
import { MergeRequestChip } from "@ui/shared/components/task-chips.js";
import { AttachmentChips } from "@ui/shared/components/attachments.js";
import { TerminalPane } from "@ui/shared/components/terminal-pane.js";
import { RoutingDecisionPanel } from "./routing-panel.js";
import { PlanReviewPanel } from "./plan-review.js";
import { FinalArtifactPanel } from "./final-artifact.js";
import { StepSettings } from "./step-settings.js";
import { StepStatus } from "./step-status.js";
import { isPlanDecisionPending, stepSession } from "./step-state.js";
import { completeInteractiveTurn, runNodeAction } from "./step-actions.js";
import type { HarnessTask, WorkflowSummary } from "@ui/app/types.js";

export function WorkflowStepPanel({
  task,
  workflow,
  stepId
}: {
  task: HarnessTask;
  workflow: WorkflowSummary;
  stepId: string | null;
}) {
  const [completeBusy, setCompleteBusy] = useState(false);
  const [draft, setDraft] = useState("");

  if (!stepId) {
    return (
      <div class="wf-pane">
        <WorkflowEmptyState
          icon="search"
          title="No step selected"
          body="Select a step on the canvas to see its agent, settings, and conversation."
        />
      </div>
    );
  }

  const step = workflow.steps[stepId];
  if (!step) {
    return (
      <div class="wf-pane">
        <WorkflowEmptyState
          icon="alert-triangle"
          title="Unknown step"
          body="This step is not part of the current workflow definition."
        />
      </div>
    );
  }

  const hasAgent = step.agent !== "none";
  const isRunning = taskIsRunning(task);
  const approved = task.workflowRun?.stepApprovals[stepId]?.status === "approved";
  const needsApproval = step.approval === "required" && !approved;
  const isActive = isStepActive(task, stepId);
  // An earlier, completed, non-terminal step can be reopened with a fresh message.
  const canRevertStep = !isActive
    && step.kind !== "terminal"
    && Boolean(task.workflowRun?.completedSteps.includes(stepId));
  const stepRun = stepRunForStep(task, stepId);
  const interactiveStep = hasAgent && (step.kind === "agent_turn" || step.kind === "conversation");
  const showStructuredSteeringChat = canShowStructuredSteeringChat(task, stepId);
  const interactiveSessionId = (ui.data?.interactiveSessions ?? []).find((s) => s.taskId === task.id)
    ?.terminalSessionId;
  const showInteractiveComplete = interactiveStep && isActive && Boolean(interactiveSessionId);
  const session = stepSession(task, stepId, { needsApproval: needsApproval && isActive });
  const decisionPending = isPlanDecisionPending(task, stepId);
  const hasActions =
    needsApproval || canRevertStep || showInteractiveComplete || Boolean(task.mergeRequest);

  async function onInteractiveComplete(outcome: "done" | "blocked"): Promise<void> {
    if (completeBusy) return;
    setCompleteBusy(true);
    try {
      await completeInteractiveTurn(task.id, outcome, "");
    } catch (err) {
      errorToast((err as Error).message);
    } finally {
      setCompleteBusy(false);
    }
  }

  async function onApproveStep(): Promise<void> {
    if (!stepId) return;
    if (draft.trim()) {
      const ok = await confirm({
        title: "Discard unsent message?",
        message: "You have an unsent message for this step. Approving discards it.",
        confirmLabel: "Discard & approve",
        tone: "danger"
      });
      if (!ok) return;
      setDraft("");
    }
    await runNodeAction(task.id, stepId, "approve");
  }

  async function onRevertAndResume(): Promise<void> {
    if (isRunning || !stepId) return;
    const label = stepId.replace(/_/g, " ");
    const ok = await confirm({
      title: `Revert to ${label} and resume?`,
      message: "Downstream progress and artifacts are discarded, and this step is restarted.",
      confirmLabel: "Revert & resume",
      tone: "danger"
    });
    if (!ok) return;
    try {
      await api(`/api/tasks/${task.id}/revert-step`, {
        method: "POST",
        body: JSON.stringify({ stepId, run: true })
      });
      toast(`Reverted to ${label}`, { tone: "success" });
      requestRefresh();
    } catch (err) {
      errorToast((err as Error).message);
    }
  }

  return (
    <div class={`wf-pane wf-step-pane${interactiveStep ? " is-terminal" : ""}`}>
      <div class="wf-step-top">
        <span class="chip wf-step-kind">{step.kind.replace(/_/g, " ")}</span>
        <h3 class="wf-step-name">{stepId.replace(/_/g, " ")}</h3>
        {step.kind === "review" && task.reviewState ? (
          <span class="wf-review-verdict">
            {`Reviewer: ${task.reviewState.replace(/_/g, " ")}${task.reviewRounds && task.reviewRounds > 0 ? ` · round ${task.reviewRounds}` : ""}`}
          </span>
        ) : null}
        <StepSettings task={task} step={step} stepId={stepId} />
      </div>

      <StepStatus session={session}>
        {hasActions ? (
          <>
            {task.mergeRequest ? <MergeRequestChip mergeRequest={task.mergeRequest} /> : null}
            {needsApproval ? (
              <button
                type="button"
                class="btn btn-sm btn-primary"
                disabled={!isActive || isRunning}
                title={
                  !isActive
                    ? "This step is not the active decision point."
                    : isRunning
                      ? "Wait for the agent to finish before approving."
                      : undefined
                }
                onClick={() => void onApproveStep()}
              >
                Approve step
              </button>
            ) : null}
            {showInteractiveComplete ? (
              <>
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  disabled={completeBusy}
                  onClick={() => void onInteractiveComplete("done")}
                >
                  Done
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  disabled={completeBusy}
                  onClick={() => void onInteractiveComplete("blocked")}
                >
                  Block
                </button>
              </>
            ) : null}
            {canRevertStep ? (
              <button
                type="button"
                class="btn btn-sm btn-danger"
                disabled={isRunning}
                onClick={() => void onRevertAndResume()}
              >
                Revert & resume
              </button>
            ) : null}
          </>
        ) : null}
      </StepStatus>

      <div class="wf-step-grid">
        <div class="wf-step-main">
          {decisionPending ? <PlanReviewPanel task={task} stepId={stepId} /> : null}
          {interactiveStep ? (
            <TerminalPane
              {...(interactiveSessionId ? { sessionId: interactiveSessionId } : {})}
              active={isActive && isRunning}
            />
          ) : null}
          {!interactiveStep || showStructuredSteeringChat ? (
            <StepChat task={task} stepId={stepId} draft={draft} onDraftChange={setDraft} />
          ) : null}
        </div>
        <aside class="wf-step-aside" aria-label="Step context">
          {decisionPending ? null : <PlanReviewPanel task={task} stepId={stepId} />}
          <RoutingDecisionPanel
            taskId={task.id}
            stepId={stepId}
            updatedAt={task.updatedAt}
            {...(stepRun && !(isActive && uiLegacyStatus(task) === "blocked") ? { run: stepRun } : {})}
          />
          {task.attachments?.length ? (
            <div class="wf-detail">
              <span class="k">Attachments</span>
              <span class="v">
                <AttachmentChips attachments={task.attachments} />
              </span>
            </div>
          ) : null}
          <FinalArtifactPanel task={task} />
        </aside>
      </div>
    </div>
  );
}
