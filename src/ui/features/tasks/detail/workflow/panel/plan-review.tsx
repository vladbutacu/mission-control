import { useState } from "preact/hooks";

import { relativeTime } from "@ui/app/state.js";
import type { HarnessTask } from "@ui/app/types.js";
import { planWasRevised } from "@ui/app/task-status.js";
import { currentPlanArtifact, isPlanDecisionPending } from "./step-state.js";

function reviewModeLabel(mode: string): string {
  if (mode === "plan_and_final") return "plan and final review";
  if (mode === "investigate") return "read-only investigation";
  return "final review only";
}

/** First three plan items, without list markers. */
export function planSummary(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((line) => line && !/^references?:/i.test(line))
    .slice(0, 3);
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

/**
 * The plan, in plain words. An open decision shows its questions and the full
 * text; a settled plan shows three bullets with the rest one click away.
 */
export function PlanReviewPanel({ task }: { task: HarnessTask }) {
  const [showFull, setShowFull] = useState(false);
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
    <section class={`tk-plan${pending ? " is-open-decision" : " is-history"}`} aria-labelledby={`tk-plan-h-${task.id}`}>
      <h3 class="tk-h" id={`tk-plan-h-${task.id}`}>{heading}</h3>
      <p class="tk-plan-meta">{meta}</p>
      {pending && policy.openDecision ? (
        <p class="tk-plan-q"><b>Open question:</b> {policy.openDecision}</p>
      ) : null}
      {pending && policy.uncertainty ? (
        <p class="tk-plan-q"><b>Not sure:</b> {policy.uncertainty}</p>
      ) : null}
      {!artifact ? (
        <p class="tk-plan-meta">The plan text is not available. Refresh before deciding.</p>
      ) : pending ? (
        <pre class="tk-plan-pre" tabIndex={0} aria-label="Full plan">{artifact.content}</pre>
      ) : (
        <ul class="tk-plan-list">
          {planSummary(artifact.content).map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      <div class="tk-plan-links">
        {artifact && !pending ? (
          <Toggle label={showFull ? "Hide full plan" : "Show full plan"} open={showFull} controls={fullId} onToggle={() => setShowFull((v) => !v)} />
        ) : null}
        <Toggle label={showHistory ? "Hide plan history" : "Show plan history"} open={showHistory} controls={historyId} onToggle={() => setShowHistory((v) => !v)} />
      </div>
      {artifact && !pending ? (
        <pre class="tk-plan-pre" id={fullId} hidden={!showFull} tabIndex={0} aria-label="Full plan">{artifact.content}</pre>
      ) : null}
      {artifact?.references.length && (pending || showFull) ? (
        <p class="tk-plan-meta mono">{`References: ${artifact.references.join(", ")}`}</p>
      ) : null}
      {history}
    </section>
  );
}
