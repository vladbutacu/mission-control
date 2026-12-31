import { useState } from "preact/hooks";

import { icon } from "@ui/shell/icons.js";
import { ATTENTION_ICON } from "@ui/shared/attention.js";
import { errorToast } from "@ui/overlays/toast.js";
import { ui, workflowForTask } from "@ui/app/state.js";
import { taskNeedsRepoBinding, isRepoBindingBlockedReason } from "@ui/app/repo-binding.js";
import type { PrimaryActionSpec } from "@ui/shared/components/task-actions.js";
import type { HarnessTask } from "@ui/app/types.js";
import type { RoutingDecisionView } from "../../../../core/runs/routing-decision.ts";

import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { BudgetDialog } from "./budget-dialog.js";
import { ContractDialog, supportsContract } from "./contract-dialog.js";
import { CheckDetails } from "./check-details.js";
import { BlockedRecovery, canRetryWithAnotherAgent } from "./blocked-recovery.js";
import { RepoBindingRecovery } from "./repo-binding-recovery.js";
import type { TicketSignal } from "./signal-state.js";
import {
  approvePlanVersion,
  completeInteractiveTurn,
  continueWithRoute,
  requestPlanChanges
} from "./workflow/panel/step-actions.js";

/** A header action wired through the page's `data-detail-action` handler. */
function ActionButton({ spec, primary }: { spec: PrimaryActionSpec; primary: boolean }) {
  const cls = spec.tone === "danger" ? "btn btn-danger" : primary ? "btn btn-primary" : "btn";
  return (
    <button class={cls} type="button" data-detail-action={spec.action} title={spec.title ?? spec.label}>
      {spec.label}
    </button>
  );
}

function PlanActions({ task }: { task: HarnessTask }) {
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [contractOpen, setContractOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const version = task.workflowRun?.planDecision?.version;
  if (version === undefined) return null;

  async function run(work: () => Promise<boolean>): Promise<void> {
    if (busy) return;
    setBusy(true);
    const ok = await work();
    setBusy(false);
    if (ok) {
      setOpen(false);
      setFeedback("");
    }
  }

  return (
    <>
      <span class="tk-sig-acts">
        <button class="btn" type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          Request changes…
        </button>
        {supportsContract(task, workflowForTask(task)) && (
          <button class="btn" type="button" disabled={busy} onClick={() => setContractOpen(true)}>
            {task.workflowRun?.executionContract ? "Review contract…" : "Approve with contract…"}
          </button>
        )}
        {!task.workflowRun?.executionContract && (
          <button class="btn btn-primary" type="button" disabled={busy} onClick={() => void run(() => approvePlanVersion(task.id, version))}>
            Approve plan
          </button>
        )}
      </span>
      {contractOpen && (
        <ContractDialog initial={task.workflowRun?.executionContract} busy={busy} onClose={() => setContractOpen(false)}
          onApprove={contract => run(async () => {
            const ok = await approvePlanVersion(task.id, version, contract);
            if (ok) setContractOpen(false);
            return ok;
          })} />
      )}
      {open ? (
        <div class="tk-sig-more">
          <label class="tk-field">
            <span>Changes to request</span>
            <textarea
              class="input"
              rows={3}
              value={feedback}
              disabled={busy}
              onInput={(event) => setFeedback((event.currentTarget as HTMLTextAreaElement).value)}
            />
          </label>
          <span class="tk-sig-acts">
            <button class="btn btn-ghost" type="button" onClick={() => setOpen(false)}>Cancel</button>
            <button
              class="btn"
              type="button"
              disabled={busy || !feedback.trim()}
              onClick={() => void run(() => requestPlanChanges(task.id, version, feedback.trim()))}
            >
              Send changes
            </button>
          </span>
        </div>
      ) : null}
    </>
  );
}

function ReviewReworkActions({ task, action }: { task: HarnessTask; action: PrimaryActionSpec }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const version = task.workflowRun?.planDecision?.version;
  const fieldId = `revise-plan-${task.id}`;

  return (
    <>
      <span class="tk-sig-acts">
        {version !== undefined && task.workflowRun?.reviewPolicy ? (
          <button class="btn" type="button" onClick={() => setOpen(true)}>Revise plan…</button>
        ) : null}
        <ActionButton spec={action} primary />
      </span>
      {open && version !== undefined ? (
        <EditDialog open title="Revise plan" primaryLabel="Request revised plan"
          dirty={Boolean(feedback.trim())} busy={busy} onClose={() => setOpen(false)}
          onSubmit={async () => {
            if (busy || !feedback.trim()) return;
            setBusy(true);
            try {
              if (await requestPlanChanges(task.id, version, feedback.trim())) setOpen(false);
            } finally { setBusy(false); }
          }}>
          <EditField label="What should change?" htmlFor={fieldId}>
            <textarea id={fieldId} class="input" value={feedback} required rows={3}
              onInput={(event) => setFeedback(event.currentTarget.value)} />
          </EditField>
        </EditDialog>
      ) : null}
    </>
  );
}

function QuotaActions({ task, blocked }: { task: HarnessTask; blocked: NonNullable<RoutingDecisionView["blocked"]> }) {
  const [choice, setChoice] = useState(0);
  const [busy, setBusy] = useState(false);
  const stepId = task.workflowRun?.currentStepId;
  const route = blocked.alternatives[choice];
  const name = `tk-quota-${task.id}`;
  return (
    <>
      <span class="tk-sig-acts">
        <button class="btn" type="button" data-detail-action="resume">Resume step</button>
        {route && stepId ? (
          <button
            class="btn btn-primary"
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await continueWithRoute(task.id, stepId, route, Boolean(blocked.allowQualityException));
              setBusy(false);
            }}
          >
            {`Use ${route.toolId} / ${route.modelPoolId} for this step`}
          </button>
        ) : null}
      </span>
      {blocked.alternatives.length > 1 ? (
        <fieldset class="tk-sig-more tk-opts">
          <legend class="sr-only">Model for this step</legend>
          {blocked.alternatives.map((alt, index) => (
            <label class="tk-opt" key={`${alt.toolId}:${alt.modelPoolId}`}>
              <input type="radio" name={name} checked={index === choice} onChange={() => setChoice(index)} />
              <span class="mono">{`${alt.toolId} / ${alt.modelPoolId}`}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
    </>
  );
}

function FailedActions({ task }: { task: HarnessTask }) {
  const [other, setOther] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const workflow = workflowForTask(task);
  const needsRepo = Boolean(workflow && taskNeedsRepoBinding(task, workflow)) || isRepoBindingBlockedReason(task.blockedReason ?? "");
  return (
    <>
      <span class="tk-sig-acts">
        {canRetryWithAnotherAgent(task) ? (
          <button class="btn" type="button" aria-expanded={other} onClick={() => setOther((v) => !v)}>
            Retry with another agent…
          </button>
        ) : null}
        {task.executionBudget && task.blockedReason?.toLowerCase().includes("budget") &&
          <button class="btn" type="button" onClick={() => setBudgetOpen(true)}>Extend budget…</button>}
        <button class="btn btn-primary" type="button" data-detail-action="resume">Retry step</button>
      </span>
      {budgetOpen && <BudgetDialog task={task} close={() => setBudgetOpen(false)} />}
      {task.blockedReason?.startsWith("Mechanical checks failed (") && (
        <CheckDetails key={task.runId} reason={task.blockedReason} runId={task.runId} />
      )}
      {other ? <BlockedRecovery task={task} onCancel={() => setOther(false)} /> : null}
      {needsRepo ? <div class="tk-sig-more"><RepoBindingRecovery task={task} /></div> : null}
    </>
  );
}

function InteractiveActions({ task, stop }: { task: HarnessTask; stop: PrimaryActionSpec | null }) {
  const [busy, setBusy] = useState(false);
  async function complete(outcome: "done" | "blocked"): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const session = ui.data?.interactiveSessions?.find(entry => entry.taskId === task.id);
      await completeInteractiveTurn(task.id, outcome, "", session?.runId);
    } catch (err) {
      errorToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <span class="tk-sig-acts">
      {stop ? <ActionButton spec={stop} primary={false} /> : null}
      <button class="btn btn-danger" type="button" disabled={busy} onClick={() => void complete("blocked")}>Block</button>
      <button class="btn btn-primary" type="button" disabled={busy} onClick={() => void complete("done")}>Done</button>
    </span>
  );
}

/** The ticket's one signal: state word, headline, detail and the actions for it. */
export function TicketSignalBand({
  task,
  signal,
  routing
}: {
  task: HarnessTask;
  signal: TicketSignal;
  routing: RoutingDecisionView | null;
}) {
  return (
    <section class={`tk-sig is-${signal.tone}`} data-attn={signal.attn} aria-label="Ticket status">
      <div class="tk-sig-row">
        <div class="tk-sig-text" role="status">
          <span class="tk-sig-word"><span class="icon-slot" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon(ATTENTION_ICON[signal.attn], 14) }} />{signal.word}</span>
          <h2 class="tk-sig-h">{signal.headline}</h2>
          {signal.detail && <span class="tk-sig-detail">{signal.detail}</span>}
        </div>
        {signal.mode === "action" && signal.action ? (
          <span class="tk-sig-acts"><ActionButton spec={signal.action} primary={signal.actionIsPrimary} /></span>
        ) : null}
        {signal.handoffAction && (
          <span class="tk-sig-acts">
            <a class="btn btn-primary" href={signal.handoffAction.url} target="_blank" rel="noopener noreferrer">
              {signal.handoffAction.label}
            </a>
          </span>
        )}
        {signal.mode === "interactive" ? <InteractiveActions task={task} stop={signal.action} /> : null}
      </div>
      {signal.mode === "review-rework" && signal.action ? <ReviewReworkActions task={task} action={signal.action} /> : null}
      {signal.mode === "plan" ? <PlanActions key={task.id + ":" + task.workflowRun?.planDecision?.version} task={task} /> : null}
      {signal.mode === "quota" && routing?.blocked ? <QuotaActions task={task} blocked={routing.blocked} /> : null}
      {signal.mode === "failed" ? <FailedActions task={task} /> : null}
    </section>
  );
}
