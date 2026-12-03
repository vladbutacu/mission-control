import { useLayoutEffect, useRef } from "preact/hooks";
import { WorkflowCanvas } from "./canvas.js";
import { WorkflowActivityPanel } from "./panel/activity.js";
import { WorkflowOverviewPanel } from "./panel/overview.js";
import { WorkflowStepPanel } from "./panel/step.js";
import { WorkflowSplitPane } from "./split-pane.js";
import { workflowForTask } from "@ui/app/state.js";
import type { HarnessTask } from "@ui/app/types.js";

export type WorkflowPanelTab = "overview" | "step" | "activity";

export interface WorkflowPaneProps {
  task: HarnessTask;
  selectedStepId: string | null;
  onSelectStep: (stepId: string | null) => void;
  activeTab: WorkflowPanelTab;
  onTabChange: (tab: WorkflowPanelTab) => void;
}

export function WorkflowPane({
  task,
  selectedStepId,
  onSelectStep,
  activeTab,
  onTabChange
}: WorkflowPaneProps) {
  const workflow = workflowForTask(task);
  const tab = activeTab;
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollByTab = useRef<Partial<Record<WorkflowPanelTab, number>>>({});

  // Each tab keeps its own scroll position, so Overview / Step / Activity do not lose the operator's place.
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollByTab.current[tab] ?? 0;
  }, [tab]);

  function setTab(next: WorkflowPanelTab): void {
    if (scrollRef.current) scrollByTab.current[tab] = scrollRef.current.scrollTop;
    onTabChange(next);
  }

  if (!workflow || !task.workflowRun) {
    return (
      <div class="wf-empty">
        <p>No workflow run is attached to this task.</p>
      </div>
    );
  }

  function handleSelect(stepId: string): void {
    onSelectStep(stepId);
    setTab("step");
  }

  return (
    <div class="wf-shell">
      <WorkflowSplitPane
        canvas={
          <WorkflowCanvas
            task={task}
            workflow={workflow}
            selectedStepId={selectedStepId}
            onSelectStep={handleSelect}
          />
        }
        panel={
          <>
            <div class="wf-tabs">
              {(["overview", "step", "activity"] as const).map((name) => (
                <button
                  key={name}
                  type="button"
                  class={`wf-tab${tab === name ? " active" : ""}`}
                  aria-pressed={tab === name}
                  onClick={() => setTab(name)}
                >
                  {name === "overview" ? "Overview" : name === "step" ? "Step" : "Activity"}
                </button>
              ))}
            </div>
            <div class="wf-panel-scroll" ref={scrollRef}>
              {tab === "overview" ? <WorkflowOverviewPanel task={task} /> : null}
              {tab === "step" ? (
                <WorkflowStepPanel task={task} workflow={workflow} stepId={selectedStepId} />
              ) : null}
              {tab === "activity" ? <WorkflowActivityPanel task={task} /> : null}
            </div>
          </>
        }
      />
    </div>
  );
}

