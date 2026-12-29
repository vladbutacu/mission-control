import { useEffect, useState } from "preact/hooks";

import { relativeTime } from "@ui/app/state.js";
import type { HarnessTask } from "@ui/app/types.js";
import { planWasRevised } from "@ui/app/task-status.js";
import { renderMarkdown } from "@ui/shared/lib/markdown.js";
import { planParts } from "./plan-text.js";
import { currentPlanArtifact, isPlanDecisionPending } from "./step-state.js";

function reviewModeLabel(mode: string): string {
  if (mode === "plan_and_final") return "plan and final review";
  if (mode === "investigate") return "read-only investigation";
  return "final review only";
}

type Decision = NonNullable<NonNullable<HarnessTask["workflowRun"]>["planDecision"]>;

function historyLine(decision: Decision, index: number): string {
  const name = index === 0 ? "First draft." : "Revised plan.";
  if (decision.status === "changes_requested") {
    return `${name} You asked for changes${decision.feedback ? `: "${decision.feedback}"` : "."}`;
  }
  if (decision.status === "approved") return `${name} You approved it ${relativeTime(decision.resolvedAt ?? decision.createdAt)}.`;
  return `${name} Waiting for your decision.`;
}

function Toggle({ label, open, onToggle, controls }: { label: string; open: boolean; onToggle: () => void; controls: string }) {
  return (
    <button class="tk-link" type="button" aria-expanded={open} aria-controls={controls} onClick={onToggle}>
      {label}
    </button>
  );
}

const WIDE_PLAN = "(min-width: 2200px)";

/** The full plan is open by default in its own column and closed below that, until the operator chooses. */
function useFullPlanOpen(openByDefault: boolean): [boolean, () => void] {
  const [choice, setChoice] = useState<boolean | null>(null);
  const [wide, setWide] = useState(() => typeof matchMedia === "function" && matchMedia(WIDE_PLAN).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const query = matchMedia(WIDE_PLAN);
    const update = (): void => setWide(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const open = choice ?? (openByDefault || wide);
  return [open, () => setChoice(!open)];
}

/**
 * The plan, in plain words. An open decision opens on the full text; a settled plan
 * shows its title, a one-line summary and a short Changes list. The full plan
 * replaces that short view and never sits beside it.
 */
export function PlanReviewPanel({ task, inDialog = false }: { task: HarnessTask; inDialog?: boolean }) {
  const pendingNow = isPlanDecisionPending(task, task.workflowRun?.currentStepId ?? "");
  const [showFull, toggleFull] = useFullPlanOpen(pendingNow);
  const [showHistory, setShowHistory] = useState(false);
  const run = task.workflowRun;
  const policy = run?.reviewPolicy;
  const decision = run?.planDecision;
  if (!run || !policy || !decision) return null;

  const artifact = currentPlanArtifact(task);
  const pending = isPlanDecisionPending(task, run.currentStepId);
  const revised = planWasRevised(task);
  const past = (run.planDecisionHistory ?? []).filter((entry) => entry !== decision);
  const fullId = `tk-plan-full-${task.id}`;
  const parts = artifact ? planParts(artifact.content) : null;
  // Without a summary or a list the full text is the only view worth showing.
  const shortView = !inDialog && Boolean(parts && (parts.summary || parts.changes.length) && !pending);
  const historyId = `tk-plan-history-${task.id}`;

  const heading = pending
    ? "Plan for your decision"
    : decision.status === "approved"
      ? "Approved plan"
      : decision.status === "changes_requested"
        ? "Plan being revised"
        : "Plan";
  const meta = pending
    ? revised ? "Revised after your request." : "Proposed by the agent."
    : decision.status === "approved"
      ? `You approved it ${relativeTime(decision.resolvedAt ?? decision.createdAt)}.${revised ? " Revised after your request." : ""}`
      : decision.status === "changes_requested"
        ? "You asked for changes. The agent is revising it."
        : "Not decided yet.";

  const history = (
    <div class="tk-plan-history" id={historyId} hidden={!showHistory}>
      {past.map((entry, index) => <p key={`${entry.version}-${entry.status}`}>{historyLine(entry, index)}</p>)}
      <p>{historyLine(decision, past.length)}</p>
      <p>{`Reviewed because ${policy.reason.replace(/\.$/, "").replace(/^./, (c) => c.toLowerCase())}. Review mode: ${reviewModeLabel(policy.mode)}.`}</p>
    </div>
  );

  return (
    <section class={`tk-plan${pending ? " is-open-decision" : " is-history"}`} aria-labelledby={inDialog ? undefined : `tk-plan-h-${task.id}`}>
      {inDialog ? null : <h3 class="tk-h" id={`tk-plan-h-${task.id}`}>{heading}</h3>}
      <p class="tk-plan-meta">{meta}</p>
      {run.executionContract ? (
        <details>
          <summary>Execution contract</summary>
          <p>Version {run.executionContract.version}</p>
          <ul>{run.executionContract.criteria.map(criterion => <li key={criterion.id}>{criterion.id}: {criterion.description}</li>)}</ul>
          <p>Allowed paths: {run.executionContract.allowedPaths.join(", ")}</p>
          <p>Protected paths: {run.executionContract.protectedPaths.join(", ") || "None"}</p>
          <p>Required verification: {run.executionContract.verification.join(", ")}</p>
          {run.executionContract.exceptions.map(exception => <p key={exception.path}>Exception {exception.path}: {exception.reason}</p>)}
        </details>
      ) : null}
      {pending && policy.openDecision ? (
        <p class="tk-plan-q"><b>Open question:</b> {policy.openDecision}</p>
      ) : null}
      {pending && policy.uncertainty ? (
        <p class="tk-plan-q"><b>Not sure:</b> {policy.uncertainty}</p>
      ) : null}
      {!artifact ? (
        <p class="tk-plan-meta">The plan text is not available. Refresh before deciding.</p>
      ) : (
        <>
          {parts?.title ? <p class="tk-plan-title">{parts.title}</p> : null}
          {showFull || !shortView ? (
            <div
              class="tk-plan-md message-body"
              id={fullId}
              tabIndex={0}
              role="region"
              aria-label="Full plan"
              dangerouslySetInnerHTML={{ __html: renderMarkdown(parts?.body ?? "", "description") }}
            />
          ) : (
            <>
              {parts?.summary ? <p class="tk-plan-summary">{parts.summary}</p> : null}
              {parts?.changes.length ? (
                <>
                  <p class="tk-plan-sub">Changes</p>
                  <ol class="tk-plan-list">
                    {parts.changes.map((line) => <li key={line}><span class="tk-plan-line" title={line}>{line}</span></li>)}
                  </ol>
                </>
              ) : null}
            </>
          )}
        </>
      )}
      <div class="tk-plan-links">
        {artifact && shortView ? (
          <Toggle label={showFull ? "Hide full plan" : "Show full plan"} open={showFull} controls={fullId} onToggle={toggleFull} />
        ) : null}
        <Toggle label={showHistory ? "Hide plan history" : "Show plan history"} open={showHistory} controls={historyId} onToggle={() => setShowHistory((v) => !v)} />
      </div>
      {artifact?.references.length && (pending || showFull || !shortView) ? (
        <p class="tk-plan-meta mono">{`References: ${artifact.references.join(", ")}`}</p>
      ) : null}
      {history}
    </section>
  );
}
