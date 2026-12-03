import { useState } from "preact/hooks";

import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import type { HarnessTask } from "@ui/app/types.js";
import { isPlanDecisionPending } from "./step-state.js";

function reviewModeLabel(mode: string): string {
  if (mode === "plan_and_final") return "Plan and final review";
  if (mode === "investigate") return "Read-only investigation";
  return "Final review only";
}

export function PlanReviewPanel({ task, stepId }: { task: HarnessTask; stepId: string }) {
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const run = task.workflowRun;
  const policy = run?.reviewPolicy;
  const decision = run?.planDecision;
  if (!policy || !decision) return null;

  const artifact = run.planArtifacts?.find((item) => item.version === decision.version);
  const isPendingGate = isPlanDecisionPending(task, stepId);

  async function approve(): Promise<void> {
    if (!artifact || busy) return;
    setBusy(true);
    try {
      await api(`/api/tasks/${task.id}/approve-plan`, {
        method: "POST",
        body: JSON.stringify({ version: artifact.version })
      });
      toast(`Plan version ${artifact.version} approved`, { tone: "success" });
      requestRefresh();
    } catch (error) {
      errorToast((error as Error).message);
      requestRefresh();
    } finally {
      setBusy(false);
    }
  }

  async function requestChanges(): Promise<void> {
    const note = feedback.trim();
    if (!artifact || !note || busy) return;
    setBusy(true);
    try {
      await api(`/api/tasks/${task.id}/request-plan-changes`, {
        method: "POST",
        body: JSON.stringify({ version: artifact.version, feedback: note })
      });
      toast("Plan changes requested", { tone: "success" });
      requestRefresh();
    } catch (error) {
      errorToast((error as Error).message);
      requestRefresh();
    } finally {
      setBusy(false);
    }
  }

  const title = artifact ? `Plan version ${artifact.version}` : "Plan review";
  const statusChip = (
    <span class={`chip wf-plan-decision wf-plan-decision-${decision.status}`}>
      {decision.status.replace(/_/g, " ")}
    </span>
  );
  const details = artifact ? (
    <details class="wf-plan-artifact" open={isPendingGate}>
      <summary>Review plan version {artifact.version}</summary>
      <pre>{artifact.content}</pre>
      {artifact.references.length ? (
        <ul class="wf-plan-references">
          {artifact.references.map((reference) => <li key={reference}>{reference}</li>)}
        </ul>
      ) : null}
    </details>
  ) : (
    <p class="wf-plan-missing muted">The plan artifact is not available. Refresh before deciding.</p>
  );

  // History: the decision is settled or not at this gate, so it reads as a quiet record.
  if (!isPendingGate) {
    return (
      <section class="wf-plan-review-card is-history" aria-label="Plan history">
        <div class="wf-plan-review-head">
          <strong>{`${title} · history`}</strong>
          {statusChip}
        </div>
        <p class="muted wf-plan-policy">{reviewModeLabel(policy.mode)} · policy revision {policy.revision}</p>
        <p class="wf-plan-reason">{policy.reason}</p>
        {policy.openDecision ? (
          <p class="wf-plan-open-decision muted"><strong>Raised at review:</strong> {policy.openDecision}</p>
        ) : null}
        {details}
      </section>
    );
  }

  return (
    <section class="wf-plan-review-card is-open-decision" aria-label="Plan review decision">
      <div class="wf-plan-review-head">
        <strong>{`Your decision: ${title}`}</strong>
        {statusChip}
      </div>
      <p class="muted wf-plan-policy">{reviewModeLabel(policy.mode)} · policy revision {policy.revision}</p>
      <p class="wf-plan-reason">{policy.reason}</p>
      {policy.openDecision ? (
        <p class="wf-plan-open-decision"><strong>Open decision:</strong> {policy.openDecision}</p>
      ) : null}
      {policy.uncertainty ? (
        <p class="wf-plan-uncertainty"><strong>Uncertainty:</strong> {policy.uncertainty}</p>
      ) : null}
      {details}
      <div class="wf-plan-actions">
        <button class="btn btn-primary" type="button" disabled={!artifact || busy} onClick={() => void approve()}>
          {`Approve plan version ${decision.version}`}
        </button>
        <label class="wf-plan-feedback">
          <span>Changes to request</span>
          <textarea
            rows={2}
            value={feedback}
            disabled={busy}
            onInput={(event) => setFeedback((event.currentTarget as HTMLTextAreaElement).value)}
          />
        </label>
        <button
          class="btn btn-secondary"
          type="button"
          disabled={!artifact || !feedback.trim() || busy}
          onClick={() => void requestChanges()}
        >
          Request changes
        </button>
      </div>
    </section>
  );
}
