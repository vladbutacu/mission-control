import { useRef, useState } from "preact/hooks";
import { unwrapPlanContent } from "@harness/core/prompts/plan-markers.ts";
import type { HarnessTask } from "@ui/app/types.js";
import { navigate } from "@ui/app/router.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { icon } from "@ui/shell/icons.js";
import { approvePlanVersion, requestPlanChanges } from "../tasks/detail/workflow/panel/step-actions.js";

function pendingArtifact(task: HarnessTask) {
  const run = task.workflowRun;
  const policy = run?.reviewPolicy;
  const decision = run?.planDecision;
  if (!run || !policy || !decision || task.resolution || task.pausedAt ||
      decision.status !== "pending" || decision.policyRevision !== policy.revision ||
      run.currentStepId !== policy.gateStepId) return;
  const artifact = run.planArtifacts?.filter(item => item.stepId === policy.planningStepId).at(-1);
  if (!artifact || artifact.version !== decision.version || !artifact.content?.trim() || !unwrapPlanContent(artifact.content)) return;
  if (policy.reviewStepId && run.planReviews?.filter(review => review.version === decision.version).at(-1)?.verdict !== "approved") return;
  return artifact;
}

export function changedLines(before: string, after: string) {
  const lines = (text: string) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const oldLines = lines(before), newLines = lines(after);
  // Bound the comparison for unusually large plans.
  if (oldLines.length * newLines.length > 250_000) return { added: newLines, removed: oldLines };
  const lengths = Array.from({ length: oldLines.length + 1 }, () => new Uint32Array(newLines.length + 1));
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = newLines.length - 1; j >= 0; j--) {
      lengths[i]![j] = oldLines[i] === newLines[j] ? 1 + lengths[i + 1]![j + 1]! :
        Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  const added: string[] = [], removed: string[] = [];
  let i = 0, j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) { i++; j++; }
    else if (i < oldLines.length && (j === newLines.length || lengths[i + 1]![j]! >= lengths[i]![j + 1]!)) removed.push(oldLines[i++]!);
    else added.push(newLines[j++]!);
  }
  return { added, removed };
}

export function PlanQueueRow({ task, project }: { task: HarnessTask; project?: string | undefined }) {
  const [expanded, setExpanded] = useState(false);
  const [requestVersion, setRequestVersion] = useState<number>();
  const [feedback, setFeedback] = useState("");
  const [busyVersion, setBusyVersion] = useState<number>();
  const [failed, setFailed] = useState(false);
  const [decidedVersion, setDecidedVersion] = useState<number>();
  const inFlight = useRef<number | undefined>(undefined);
  const row = useRef<HTMLDivElement>(null);
  const artifact = pendingArtifact(task);
  const displayedVersion = useRef<number | undefined>(undefined);
  displayedVersion.current = artifact?.version;
  const busy = busyVersion !== undefined && busyVersion === artifact?.version;
  const decided = decidedVersion !== undefined && decidedVersion === artifact?.version;
  const run = task.workflowRun;
  const policy = run?.reviewPolicy;
  const previous = artifact && run?.planArtifacts?.filter(item =>
    item.stepId === artifact.stepId && item.version < artifact.version).at(-1);
  const changes = previous && artifact ? changedLines(unwrapPlanContent(previous.content), unwrapPlanContent(artifact.content)) : undefined;
  const reviews = artifact ? run?.planReviews?.filter(review => review.version === artifact.version) ?? [] : [];
  const panelId = `home-plan-${task.id}`;

  async function decide(kind: "approve" | "request") {
    if (!artifact || inFlight.current === artifact.version || decided ||
        kind === "request" && (requestVersion !== artifact.version || !feedback.trim())) return;
    inFlight.current = artifact.version;
    setBusyVersion(artifact.version);
    setFailed(false);
    try {
      const ok = kind === "approve" ? await approvePlanVersion(task.id, artifact.version) :
        await requestPlanChanges(task.id, artifact.version, feedback.trim());
      if (displayedVersion.current !== artifact.version) return;
      if (!ok) {
        setFailed(true);
        return;
      }
      setDecidedVersion(artifact.version);
      setFeedback("");
      setRequestVersion(undefined);
      const next = row.current?.nextElementSibling?.querySelector<HTMLButtonElement>(".queue-row");
      const heading = document.getElementById("home-queue-heading");
      if (next) next.focus();
      else heading?.focus();
    } catch {
      setFailed(true);
    } finally {
      if (inFlight.current === artifact.version) {
        inFlight.current = undefined;
        setBusyVersion(undefined);
      }
    }
  }

  return <div class="home-plan-row" ref={row}>
    <button class="queue-row" type="button" data-attn="plan" aria-expanded={expanded} aria-controls={panelId}
      onClick={() => setExpanded(value => !value)}>
      <span class="queue-glyph" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon("plan", 15) }} />
      <span class="queue-title"><b>{task.title}</b>{project && <span>{project}</span>}</span>
      <span class="queue-detail">{artifact ? `Plan v${artifact.version} pending` : "Plan needs refresh"}</span>
      <span class="queue-chev" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon(expanded ? "chevron-down" : "chevron-right", 16) }} />
    </button>
    <div id={panelId} class="home-plan-detail" hidden={!expanded}>
      <p>{project ? project + " · " : ""}{task.title}{artifact ? ` · Plan v${artifact.version} · Pending` : ""}</p>
      {!artifact ? <p>The plan text is not available for a decision. Refresh to check its status.</p> : <>
        {policy?.openDecision && <p><b>Open question</b> {policy.openDecision}</p>}
        {policy?.uncertainty && <p><b>Uncertainty</b> {policy.uncertainty}</p>}
        {run?.planQuestion && <p><b>Plan question</b> {run.planQuestion}</p>}
        <pre class="home-plan-content">{unwrapPlanContent(artifact.content)}</pre>
        {run?.executionContract && <details open>
          <summary>Execution contract</summary>
          <ul>{run.executionContract.criteria.map(criterion => <li key={criterion.id}>{criterion.id}: {criterion.description}</li>)}</ul>
          <p>Allowed paths: {run.executionContract.allowedPaths.join(", ")}</p>
          <p>Protected paths: {run.executionContract.protectedPaths.join(", ") || "None"}</p>
          <p>Required verification: {run.executionContract.verification.join(", ")}</p>
          {run.executionContract.exceptions.map(exception => <p key={exception.path}>Exception {exception.path}: {exception.reason}</p>)}
        </details>}
        {reviews.map((review, index) => <p key={index}><b>Review: {review.verdict}</b> {review.findings}</p>)}
        {previous && changes && <details>
          <summary>Changes since v{previous.version}</summary>
          {changes.added.length > 0 && <><b>Added</b><ul>{changes.added.map((line, i) => <li key={i}>{line}</li>)}</ul></>}
          {changes.removed.length > 0 && <><b>Removed</b><ul>{changes.removed.map((line, i) => <li key={i}>{line}</li>)}</ul></>}
          <p>Previous plan</p><pre>{unwrapPlanContent(previous.content)}</pre>
        </details>}
      </>}
      {artifact && !decided && <>
        <div class="home-plan-actions">
          <button type="button" class="btn btn-primary" disabled={busy || requestVersion !== undefined}
            onClick={() => void decide("approve")}>Approve plan</button>
          <button type="button" class="btn" disabled={busy} onClick={() => setRequestVersion(artifact.version)}>Request changes</button>
        </div>
        {requestVersion !== undefined && <div class="home-plan-feedback">
          {requestVersion !== artifact.version && <p>The plan changed. Review the current version before sending feedback.</p>}
          <label>Changes to request
            <textarea class="input" rows={3} value={feedback} disabled={busy}
              onInput={event => setFeedback(event.currentTarget.value)} />
          </label>
          <div class="home-plan-actions">
            <button type="button" class="btn" disabled={busy} onClick={() => setRequestVersion(undefined)}>Cancel</button>
            {requestVersion === artifact.version ?
              <button type="button" class="btn" disabled={busy || !feedback.trim()} onClick={() => void decide("request")}>Send changes</button> :
              <button type="button" class="btn" disabled={busy} onClick={() => setRequestVersion(artifact.version)}>Use current version</button>}
          </div>
        </div>}
      </>}
      {failed && <p role="alert">The decision could not be confirmed. Refresh to check the plan before retrying.</p>}
      <div class="home-plan-actions">
        <button type="button" class="btn" onClick={() => navigate("task", task.id)}>Open ticket</button>
        {(!artifact || failed) && <button type="button" class="btn" onClick={requestRefresh}>Refresh</button>}
      </div>
    </div>
  </div>;
}
