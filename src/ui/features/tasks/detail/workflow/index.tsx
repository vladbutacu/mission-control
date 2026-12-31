import { draftTarget, type DraftTarget } from "./panel/draft-target.js";
import { useState } from "preact/hooks";

import { isStepActive, stepRunForStep, ui, workflowForTask } from "@ui/app/state.js";
import { taskIsRunning } from "@ui/app/task-status.js";
import { confirm } from "@ui/overlays/confirm.js";
import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import { TerminalPane } from "@ui/shared/components/terminal-pane.js";
import type { HarnessTask } from "@ui/app/types.js";

import { PrRefresh } from "../pr-refresh.js";
import { TicketHeader } from "../header.js";
import { retryInfo, retryLabel } from "../retry.js";
import { ticketSignal, stepLabel } from "../signal-state.js";
import type { TaskUsageReportState } from "../usage-report.js";
import { WorkflowCanvas } from "./canvas.js";
import { LiveRunPanel } from "./panel/activity.js";
import { DetailsSheet } from "./panel/details-sheet.js";
import { AgentModelRow } from "./panel/agent-dialog.js";
import { FinalArtifactPanel } from "./panel/final-artifact.js";
import { TicketProperties } from "./panel/ticket-properties.js";
import { useRoutingView } from "./panel/routing.js";
import { canShowStructuredSteeringChat, StepChat } from "./panel/step-chat.js";
import { WorkflowSplitPane } from "./split-pane.js";
import { WorkflowStepper, workflowHasParallelLanes } from "./stepper.js";
import { resolveTaskStepId } from "./step-messages.js";

export interface WorkflowPaneProps {
  task: HarnessTask;
  selectedStepId: string | null;
  onSelectStep: (stepId: string | null) => void;
  usage: TaskUsageReportState;
  onRefreshUsage: () => void;
}

function StepMenu({ task, stepId }: { task: HarnessTask; stepId: string }) {
  const [open, setOpen] = useState(false);
  const label = stepLabel(stepId);
  async function revert(): Promise<void> {
    setOpen(false);
    const ok = await confirm({
      title: `Revert to ${label.toLowerCase()} and resume?`,
      message: "Downstream progress and artifacts are discarded, and this step is restarted.",
      confirmLabel: "Revert & resume",
      tone: "danger"
    });
    if (!ok) return;
    try {
      await api(`/api/tasks/${task.id}/revert-step`, { method: "POST", body: JSON.stringify({ stepId, run: true }) });
      toast(`Reverted to ${label.toLowerCase()}`, { tone: "success" });
      requestRefresh();
    } catch (err) {
      errorToast((err as Error).message);
    }
  }
  return (
    <div class="tk-menu">
      <button class="btn btn-ghost btn-sm" type="button" aria-haspopup="menu" aria-expanded={open}
        aria-label={`Step actions for ${label}`} onClick={() => setOpen((v) => !v)}>
        ⋯
      </button>
      {open ? (
        <div class="tk-menu-pop" role="menu">
          <button type="button" role="menuitem" class="tk-menu-item is-danger" onClick={() => void revert()}>
            {`Revert to ${label.toLowerCase()} and resume…`}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The in-progress ticket screen: header with the one signal, the stepper, the
 * conversation that fills the height, and a side column with the approved
 * plan, the agent row and the live run. From 2200px the live run gets its own
 * column. The request, facts, reviews and timeline open from the header.
 */
export function WorkflowPane({
  task,
  selectedStepId,
  onSelectStep,
  usage,
  onRefreshUsage
}: WorkflowPaneProps) {
  const workflow = workflowForTask(task);
  const [drafts, setDrafts] = useState<Record<string, { text: string; target: DraftTarget }>>({});
  const [detailsOpen, setDetailsOpen] = useState(false);
  const stepId = resolveTaskStepId(task, workflow ?? null, selectedStepId);
  const currentStepId = task.workflowRun?.currentStepId ?? null;
  const stepRun = stepId ? stepRunForStep(task, stepId) : undefined;
  const isActive = stepId ? isStepActive(task, stepId) : false;
  const { view: routing } = useRoutingView(
    task.id,
    stepId,
    task.updatedAt,
    !isActive || stepRun?.status === "running" ? stepRun : undefined
  );
  // The header speaks for the current step, so it needs that step's routing even while another is shown.
  const currentRun = currentStepId ? stepRunForStep(task, currentStepId) : undefined;
  const { view: otherRouting } = useRoutingView(
    task.id,
    currentStepId && currentStepId !== stepId ? currentStepId : null,
    task.updatedAt,
    currentRun?.status === "running" ? currentRun : undefined
  );
  const headerRouting = stepId === currentStepId ? routing : otherRouting;
  const signal = ticketSignal(task, headerRouting);
  const draftKey = JSON.stringify([task.id, stepId]);
  const currentTarget = stepId ? draftTarget(task.id, stepId, task.activeSteeringAttempt?.stepId === stepId
    ? task.activeSteeringAttempt.runId : task.runId) : null;
  const draft = drafts[draftKey];

  const details = (
    <DetailsSheet task={task} open={detailsOpen} usage={usage} onRefreshUsage={onRefreshUsage} onClose={() => setDetailsOpen(false)} />
  );
  const openDetails = (): void => setDetailsOpen(true);

  if (!workflow || !task.workflowRun || !stepId) {
    return (
      <div class="tk">
        <TicketHeader task={task} signal={signal} routing={null} onOpenDetails={openDetails} />
        <div class="wf-empty">
          <p>No workflow run is attached to this task.</p>
          {task.mergeRequest && <dl class="tk-dl"><PrRefresh task={task} /></dl>}
        </div>
        {details}
      </div>
    );
  }

  const step = workflow.steps[stepId];
  const interactiveStep = Boolean(step && step.agent !== "none" && (step.kind === "agent_turn" || step.kind === "conversation"));
  const interactiveSessionId = (ui.data?.interactiveSessions ?? []).find((s) => s.taskId === task.id)?.terminalSessionId;
  // The terminal takes the conversation's slot only while a live interactive session exists.
  const showTerminal = interactiveStep && isActive && Boolean(interactiveSessionId);
  const showChat = !showTerminal || canShowStructuredSteeringChat(task, stepId);
  const canRevert = !isActive && step?.kind !== "terminal" && task.workflowRun.completedSteps.includes(stepId);
  const pending = signal.mode === "plan";
  const parallel = workflowHasParallelLanes(workflow);

  const retry = retryInfo(task, stepId);
  const grid = (
    <div class={`tk-ws${pending ? " is-pending" : ""}`}>
      {parallel ? null : (
        <WorkflowStepper task={task} workflow={workflow} selectedStepId={stepId} currentTone={signal.tone}
          onSelectStep={(id) => onSelectStep(id)} />
      )}
      <div class="tk-convhead">
        <h2 class="tk-conv-h">Conversation</h2>
        <span class="tk-conv-meta">
          {stepLabel(stepId)}
          {retry ? <>{" · "}<b class={retry.count >= retry.max ? "is-last" : ""}>{retryLabel(retry)}</b></> : null}
        </span>
        {canRevert ? <StepMenu task={task} stepId={stepId} /> : null}
      </div>
      <div class="tk-mainwrap" id="tk-main">
        {showTerminal ? <TerminalPane sessionId={interactiveSessionId} active={taskIsRunning(task)} /> : null}
        {showChat ? <StepChat key={JSON.stringify(currentTarget)} task={task} stepId={stepId} draft={draft?.text ?? ""} draftTarget={draft?.target ?? null}
          currentTarget={currentTarget!} onDraftChange={(text) => setDrafts(previous => {
            const next = { ...previous };
            if (!text) delete next[draftKey];
            else next[draftKey] = { text, target: previous[draftKey]?.target ?? currentTarget! };
            return next;
          })} onReviewDraft={() => setDrafts(previous => {
            const existing = previous[draftKey];
            return existing ? { ...previous, [draftKey]: { ...existing, target: currentTarget! } } : previous;
          })} routing={routing} /> : null}
      </div>
      <aside class="tk-rail" aria-label="Ticket context">
        <div class="tk-ctx">
          <TicketProperties task={task} key={task.id} />
          <FinalArtifactPanel task={task} />
          {step ? (
            <section class="tk-agent" aria-labelledby={`tk-agent-h-${stepId}`}>
              <h3 class="tk-h" id={`tk-agent-h-${stepId}`}>Agent and model</h3>
              <AgentModelRow task={task} step={step} stepId={stepId} routing={routing} />
            </section>
          ) : null}
        </div>
        <LiveRunPanel task={task} />
      </aside>
    </div>
  );

  return (
    <div class="tk">
      <TicketHeader task={task} signal={signal} routing={headerRouting} onOpenDetails={openDetails} />
      {parallel ? (
        <WorkflowSplitPane
          canvas={<WorkflowCanvas task={task} workflow={workflow} selectedStepId={stepId} onSelectStep={(id) => onSelectStep(id)} />}
          panel={grid}
        />
      ) : grid}
      {details}
    </div>
  );
}
