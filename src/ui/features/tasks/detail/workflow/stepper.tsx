import { useState } from "preact/hooks";

import { taskIsProcessing } from "@ui/app/task-status.js";
import type { HarnessTask, WorkflowSummary } from "@ui/app/types.js";
import { stepLabel, type SignalTone } from "../signal-state.js";
import { nodeVisualState } from "./state.js";

const STATE_WORD: Record<string, string> = {
  done: "Done",
  running: "Running",
  current: "Current",
  blocked: "Failed",
  upcoming: "Upcoming"
};

/** True when the workflow forks into parallel lanes; only then the canvas is worth its height. */
export function workflowHasParallelLanes(workflow: WorkflowSummary): boolean {
  return workflow.stepIds.some((id) => (workflow.steps[id]?.parallel?.length ?? 0) > 0);
}

/**
 * One slim line of steps. Only the current step shows its state word in view;
 * the others carry it for screen readers. On phones it collapses to a summary.
 */
export function WorkflowStepper({
  task,
  workflow,
  selectedStepId,
  currentTone,
  onSelectStep
}: {
  task: HarnessTask;
  workflow: WorkflowSummary;
  selectedStepId: string | null;
  currentTone: SignalTone;
  onSelectStep: (stepId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const currentId = task.workflowRun?.currentStepId ?? null;
  const index = currentId ? workflow.stepIds.indexOf(currentId) : -1;
  const flow = workflow.reviewBeforePush;
  const label = (id: string | null) => flow && id === flow.reviewStepId ? "Local review"
    : flow && id === flow.publishStepId ? "Push and create PR" : stepLabel(id);
  const atHandoff = currentId === "handoff" && Boolean(task.mergeRequest);
  const currentWord = currentTone === "need" && !atHandoff ? "Needs you" : taskIsProcessing(task) ? "Processing"
    : (currentId ? STATE_WORD[nodeVisualState(currentId, task, workflow)] : "") ?? "";
  const listId = `tk-steps-${task.id}`;

  return (
    <nav class={`tk-steps${open ? " is-open" : ""}`} aria-label="Steps">
      <button class="tk-steps-summary" type="button" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((v) => !v)}>
        <span>
          {index >= 0 ? `Step ${index + 1} of ${workflow.stepIds.length}: ` : ""}
          <b>{label(currentId)}</b>
          {currentWord && currentWord !== label(currentId) ? ` · ${currentWord}` : ""}
        </span>
        <span aria-hidden="true">▾</span>
      </button>
      <ol class="tk-steps-list" id={listId}>
        {workflow.stepIds.map((id) => {
          const state = nodeVisualState(id, task, workflow);
          const isCurrent = id === currentId;
          const tone = isCurrent && currentTone === "need" ? "need" : state;
          const word = isCurrent ? currentWord : STATE_WORD[state] ?? "";
          return (
            <li key={id}>
              <button
                type="button"
                class={`tk-step is-${tone}${id === selectedStepId ? " is-selected" : ""}`}
                aria-current={isCurrent ? "step" : undefined}
                aria-pressed={id === selectedStepId}
                onClick={() => {
                  onSelectStep(id);
                  setOpen(false);
                }}
              >
                <span class="tk-step-g" aria-hidden="true">{state === "done" ? "✓" : ""}</span>
                <span>{label(id)}</span>
                {isCurrent && word !== label(id) ? <small>{word}</small> : <small class="sr-only">{word}</small>}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
