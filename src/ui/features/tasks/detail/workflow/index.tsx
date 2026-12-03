import { useLayoutEffect, useRef, useState } from "preact/hooks";

import { isStepActive, stepRunForStep, ui, workflowForTask } from "@ui/app/state.js";
import { taskIsRunning, uiLegacyStatus } from "@ui/app/task-status.js";
import { confirm } from "@ui/overlays/confirm.js";
import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import { TerminalPane } from "@ui/shared/components/terminal-pane.js";
import type { HarnessTask } from "@ui/app/types.js";

import { TicketHeader } from "../header.js";
import { ticketSignal, stepLabel } from "../signal-state.js";
import type { TaskUsageReportState } from "../usage-report.js";
import { WorkflowCanvas } from "./canvas.js";
import { WorkflowActivityPanel } from "./panel/activity.js";
import { AgentModelRow } from "./panel/agent-dialog.js";
import { FinalArtifactPanel } from "./panel/final-artifact.js";
import { PlanReviewPanel } from "./panel/plan-review.js";
import { useRoutingView } from "./panel/routing.js";
import { canShowStructuredSteeringChat, StepChat } from "./panel/step-chat.js";
import { TicketFacts } from "./panel/ticket-facts.js";
import { WorkflowSplitPane } from "./split-pane.js";
import { WorkflowStepper, workflowHasParallelLanes } from "./stepper.js";

export type WorkflowPanelTab = "conversation" | "activity";

export interface WorkflowPaneProps {
  task: HarnessTask;
  selectedStepId: string | null;
  onSelectStep: (stepId: string | null) => void;
  activeTab: WorkflowPanelTab;
  onTabChange: (tab: WorkflowPanelTab) => void;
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
 * conversation that fills the height, and a context rail. From 1800px the
 * Live log and Timeline get their own column and the Activity tab goes away.
 */
export function WorkflowPane({
  task,
  selectedStepId,
  onSelectStep,
  activeTab,
  onTabChange,
  usage,
  onRefreshUsage
}: WorkflowPaneProps) {
  const workflow = workflowForTask(task);
  const [draft, setDraft] = useState("");
  const threadRef = useRef<HTMLDivElement | null>(null);
  const actRef = useRef<HTMLDivElement | null>(null);
  const scroll = useRef<Partial<Record<WorkflowPanelTab, number>>>({});
  const stepId = selectedStepId ?? task.workflowRun?.currentStepId ?? null;
  const currentStepId = task.workflowRun?.currentStepId ?? null;
  const stepRun = stepId ? stepRunForStep(task, stepId) : undefined;
  const isActive = stepId ? isStepActive(task, stepId) : false;
  const { view: routing } = useRoutingView(
    task.id,
    stepId,
    task.updatedAt,
    stepRun && !(isActive && uiLegacyStatus(task) === "blocked") ? stepRun : undefined
  );
  // The header speaks for the current step, so it needs that step's routing even while another is shown.
  const currentRun = currentStepId ? stepRunForStep(task, currentStepId) : undefined;
  const { view: otherRouting } = useRoutingView(
    task.id,
    currentStepId && currentStepId !== stepId ? currentStepId : null,
    task.updatedAt,
    currentRun && uiLegacyStatus(task) !== "blocked" ? currentRun : undefined
  );
  const headerRouting = stepId === currentStepId ? routing : otherRouting;
  const signal = ticketSignal(task, headerRouting);

  // Each tab keeps its own scroll position, so switching keeps the operator's place.
  useLayoutEffect(() => {
    const el = activeTab === "activity" ? actRef.current : threadRef.current;
    const saved = scroll.current[activeTab];
    if (el && saved !== undefined) el.scrollTop = saved;
  }, [activeTab]);

  function setTab(next: WorkflowPanelTab): void {
    const el = activeTab === "activity" ? actRef.current : threadRef.current;
    if (el) scroll.current[activeTab] = el.scrollTop;
    onTabChange(next);
  }

  if (!workflow || !task.workflowRun || !stepId) {
    return (
      <div class="tk">
        <TicketHeader task={task} signal={signal} routing={null} />
        <div class="wf-empty"><p>No workflow run is attached to this task.</p></div>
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

  const grid = (
    <div class={`tk-ws${pending ? " is-pending" : ""}${activeTab === "activity" ? " is-activity" : ""}`}>
      {parallel ? null : (
        <WorkflowStepper task={task} workflow={workflow} selectedStepId={stepId} currentTone={signal.tone}
          onSelectStep={(id) => onSelectStep(id)} />
      )}
      <div class="tk-tabs">
        <div class="tk-tablist" role="tablist" aria-label="Step views">
          {(["conversation", "activity"] as const).map((name) => (
            <button
              key={name}
              type="button"
              role="tab"
              id={`tk-tab-${name}`}
              aria-selected={activeTab === name}
              aria-controls={name === "activity" ? "tk-act" : "tk-main"}
              class={`tk-tab${name === "activity" ? " tk-tab-act" : ""}`}
              onClick={() => setTab(name)}
            >
              {name === "conversation" ? "Conversation" : "Activity"}
            </button>
          ))}
        </div>
        {canRevert ? <StepMenu task={task} stepId={stepId} /> : null}
      </div>
      <div class="tk-mainwrap" id="tk-main" role="tabpanel" aria-labelledby="tk-tab-conversation">
        {showTerminal ? <TerminalPane sessionId={interactiveSessionId} active={taskIsRunning(task)} /> : null}
        {showChat ? <StepChat task={task} stepId={stepId} draft={draft} onDraftChange={setDraft} threadRef={threadRef} /> : null}
      </div>
      <aside class="tk-rail" aria-label="Ticket context">
        <PlanReviewPanel task={task} />
        <FinalArtifactPanel task={task} />
        {step ? (
          <section class="tk-agent" aria-labelledby={`tk-agent-h-${stepId}`}>
            <h3 class="tk-h" id={`tk-agent-h-${stepId}`}>Agent and model</h3>
            <AgentModelRow task={task} step={step} stepId={stepId} routing={routing} />
          </section>
        ) : null}
        <TicketFacts task={task} usage={usage} onRefreshUsage={onRefreshUsage} />
      </aside>
      <div class="tk-act" id="tk-act" role="tabpanel" aria-labelledby="tk-tab-activity" ref={actRef}>
        <WorkflowActivityPanel task={task} />
      </div>
    </div>
  );

  return (
    <div class="tk">
      <TicketHeader task={task} signal={signal} routing={headerRouting} />
      {parallel ? (
        <WorkflowSplitPane
          canvas={<WorkflowCanvas task={task} workflow={workflow} selectedStepId={stepId} onSelectStep={(id) => onSelectStep(id)} />}
          panel={grid}
        />
      ) : grid}
    </div>
  );
}
