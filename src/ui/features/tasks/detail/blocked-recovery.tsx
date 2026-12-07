import { resumeWithReview } from "@ui/shared/resume-with-review.js";
import { AgentOption } from "@ui/shared/components/agent-option.js";
import { missionControlFirst } from "@ui/shared/agent-options.js";
import { useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { defaultHarnessAgent, resolvedStepAgent, ui } from "@ui/app/state.js";
import { uiLegacyStatus } from "@ui/app/task-status.js";
import { toast, errorToast } from "@ui/overlays/toast.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { formatBlockedReason } from "./blocked-reason.js";
import type { AgentSummary, HarnessTask } from "@ui/app/types.js";

function retryAlternatives(task: HarnessTask): AgentSummary[] {
  const currentAgent = resolvedStepAgent(task) ?? defaultHarnessAgent();
  return missionControlFirst(ui.data?.agents ?? []).filter((agent) => agent.id !== currentAgent);
}

/** True when a blocked step can be retried on a different agent. */
export function canRetryWithAnotherAgent(task: HarnessTask): boolean {
  return uiLegacyStatus(task) === "blocked" &&
    formatBlockedReason(task.blockedReason ?? "").recoverable &&
    Boolean(task.workflowRun?.currentStepId) &&
    retryAlternatives(task).length > 0;
}

/** Pick another agent for the blocked step, then resume. Shown inside the header signal. */
export function BlockedRecovery({ task, onCancel }: { task: HarnessTask; onCancel: () => void }) {
  const alternatives = retryAlternatives(task);
  const stepId = task.workflowRun?.currentStepId;
  const [retryAgent, setRetryAgent] = useState(alternatives[0]?.id ?? "");

  if (!canRetryWithAnotherAgent(task) || !stepId) return null;
  const chosen = alternatives.find((agent) => agent.id === retryAgent)?.displayName ?? retryAgent;

  async function handleRetry(): Promise<void> {
    if (!retryAgent || !stepId) return;
    try {
      if (!await resumeWithReview(task, () => api(`/api/tasks/${task.id}/stage-agents/${encodeURIComponent(stepId)}`, {
        method: "POST",
        body: JSON.stringify({ agent: retryAgent })
      }))) return;
      toast(`Resumed ${stepId} with ${retryAgent}.`, { tone: "success" });
      requestRefresh();
    } catch (err) {
      errorToast((err as Error).message);
    }
  }

  return (
    <div class="tk-sig-more tk-sig-inline">
      <label class="tk-field">
        <span>Agent for the retry</span>
        <select
          class="select agent-picker"
          value={retryAgent}
          onChange={(e) => setRetryAgent((e.currentTarget as HTMLSelectElement).value)}
        >
          {alternatives.map((agent) => (
            <AgentOption key={agent.id} value={agent.id}>{agent.displayName}</AgentOption>
          ))}
        </select>
      </label>
      <span class="tk-sig-acts">
        <button class="btn btn-ghost" type="button" onClick={onCancel}>Cancel</button>
        <button class="btn btn-primary" type="button" onClick={() => void handleRetry()}>
          {`Retry with ${chosen}`}
        </button>
      </span>
    </div>
  );
}
