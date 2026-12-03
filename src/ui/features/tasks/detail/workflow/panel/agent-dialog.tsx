import { useRef, useState } from "preact/hooks";

import {
  effectiveTaskEffort,
  modelPoolDisplayName,
  preferredStepAgent,
  preferredStepModelPool,
  resolvedStepAgent,
  stepRunModelPoolId,
  ui,
  workflowStepAgent
} from "@ui/app/state.js";
import { taskIsRunning } from "@ui/app/task-status.js";
import { EFFORT_OPTIONS } from "@ui/features/workflows/options.js";
import type { HarnessTask, WorkflowSummary } from "@ui/app/types.js";
import type { RoutingDecisionView } from "../../../../../../core/runs/routing-decision.ts";

import { AgentLogo, isKnownAgentLogo } from "./agent-logo.js";
import { agentVisual } from "./step-setting-visual.js";
import { setStepAgent, setStepEffort, setStepModel } from "./step-actions.js";
import { useDiscardGuard } from "./agent-dialog-guard.js";
import { stepLabel } from "../../signal-state.js";

type WorkflowStep = WorkflowSummary["steps"][string];

function sourceLabel(source: string): string {
  if (source === "quality-exception") return "step exception";
  if (source === "pin") return "pinned";
  if (source === "optimizer-fallback") return "fallback";
  return "routed";
}

function quotaLabel(state: string | undefined): string {
  if (state === "exhausted") return "Used up";
  if (state === "nearing") return "Close to its limit";
  if (state === "available") return "ok";
  return "Unknown";
}

function Logo({ id, name }: { id: string; name: string }) {
  if (isKnownAgentLogo(id)) return <AgentLogo id={id} title={name} />;
  const visual = agentVisual(id, name);
  return <span class="tk-logo" style={{ background: visual.color }} aria-hidden="true">{visual.initial}</span>;
}

/**
 * Agent, model and effort for one step, shown once. The row opens a dialog;
 * a finished step opens it read-only so the "why" stays reachable.
 */
export function AgentModelRow({
  task,
  step,
  stepId,
  routing
}: {
  task: HarnessTask;
  step: WorkflowStep;
  stepId: string;
  routing: RoutingDecisionView | null;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const agents = ui.data?.agents ?? [];
  const hasAgent = step.agent !== "none";
  const agentId = resolvedStepAgent(task, stepId) ?? "";
  const automatic = preferredStepAgent(task, stepId) === "auto";
  const agent = agents.find((entry) => entry.id === agentId);
  const agentName = agent?.displayName ?? (agentId === "auto" ? "Automatic" : agentId || "None");
  const stepModel = modelPoolDisplayName(stepRunModelPoolId(task, stepId));
  const selectedPool = task.stageModelPoolOverrides?.[stepId] ?? "";
  const pools = (ui.data?.agentConfig?.pools ?? []).filter(
    (pool) => pool.enabled && pool.modelArgs.length > 0 &&
      (automatic ? ui.data?.agentConfig?.tools.some((tool) => tool.id === pool.toolId && tool.enabled) : pool.toolId === agentId)
  );
  const effectivePool = selectedPool || preferredStepModelPool(task, stepId) || "";
  const routedPool = routing?.decision?.modelPoolId;
  const modelName = pools.find((pool) => pool.id === effectivePool)?.displayName ?? stepModel ??
    (routedPool ? modelPoolDisplayName(routedPool) : null) ?? "Default model";
  const effort = effectiveTaskEffort(task, stepId) ?? "";
  const showEffort = hasAgent && (automatic || Boolean(agent?.supportsEffort));
  const finished = Boolean(task.resolution) ||
    (Boolean(task.workflowRun?.completedSteps.includes(stepId)) && task.workflowRun?.currentStepId !== stepId);
  const readOnly = finished || !hasAgent;
  const decision = routing?.decision;
  const exhausted = decision?.quotaState === "exhausted" || Boolean(routing?.blocked);
  const label = stepLabel(stepId);
  const running = taskIsRunning(task) && task.workflowRun?.currentStepId === stepId;

  const [draftAgent, setDraftAgent] = useState("");
  const [draftPool, setDraftPool] = useState("");
  const [draftEffort, setDraftEffort] = useState("");

  const savedAgent = task.stageAgentOverrides?.[stepId] ?? "";
  const savedEffort = task.stageEffortOverrides?.[stepId] ?? "";
  const isDirty = (): boolean =>
    !readOnly && (draftAgent !== savedAgent || draftPool !== selectedPool || draftEffort !== savedEffort);
  const requestClose = useDiscardGuard(dialogRef, isDirty);

  function open(): void {
    setDraftAgent(task.stageAgentOverrides?.[stepId] ?? "");
    setDraftPool(selectedPool);
    setDraftEffort(task.stageEffortOverrides?.[stepId] ?? "");
    dialogRef.current?.showModal();
  }

  async function save(): Promise<void> {
    dialogRef.current?.close();
    if (draftAgent !== savedAgent) await setStepAgent(task.id, stepId, draftAgent);
    if (draftPool !== selectedPool) await setStepModel(task.id, stepId, draftPool);
    if (draftEffort !== savedEffort) await setStepEffort(task.id, stepId, draftEffort);
  }

  const defaultAgent = workflowStepAgent(task, stepId);
  const defaultAgentName = defaultAgent ? (agents.find((entry) => entry.id === defaultAgent)?.displayName ?? defaultAgent) : null;
  const dialogPools = (ui.data?.agentConfig?.pools ?? []).filter(
    (pool) => pool.enabled && pool.modelArgs.length > 0 && pool.toolId === (draftAgent || agentId)
  );
  const titleId = `tk-agent-dlg-${stepId}`;

  return (
    <>
      <button
        class="tk-rowbtn"
        type="button"
        aria-haspopup="dialog"
        aria-label={readOnly ? `Show agent and model used for ${label}` : `Change agent and model for ${label}`}
        onClick={open}
      >
        <Logo id={agentId} name={agentName} />
        <span class="tk-rowbtn-v">
          <b>{agentName}</b>
          <span>{modelName}</span>
          {showEffort && effort ? <span>{`${effort} effort`}</span> : null}
          {exhausted ? <span class="tk-rowbtn-warn">Quota used up</span> : null}
        </span>
        <span class="tk-chev" aria-hidden="true">›</span>
      </button>

      <dialog class="tk-dialog" ref={dialogRef} aria-labelledby={titleId}>
        <form
          method="dialog"
          class="tk-dialog-form"
          onSubmit={(event) => {
            const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | null;
            if (submitter?.value !== "save") return;
            event.preventDefault();
            void save();
          }}
        >
          <div class="tk-dialog-head">
            <h2 id={titleId}>{readOnly ? `Agent and model used for ${label}` : `Agent and model for ${label}`}</h2>
            <p>
              {readOnly
                ? "This step is finished. Requeue the ticket to run it again."
                : running
                  ? "Applies to this step only. This step is running: a change applies from its next turn."
                  : "Applies to this step only. Other steps keep the workflow defaults."}
            </p>
          </div>
          <div class="tk-dialog-body">
            <label class="tk-field">
              <span>Agent</span>
              <select class="select" disabled={readOnly} value={draftAgent} onChange={(e) => { setDraftAgent((e.currentTarget as HTMLSelectElement).value); setDraftPool(""); }}>
                <option value="">{`Workflow default${defaultAgentName ? ` (${defaultAgentName})` : ""}`}</option>
                {agents.map((entry) => <option key={entry.id} value={entry.id}>{entry.displayName}</option>)}
              </select>
            </label>
            <label class="tk-field">
              <span>Model</span>
              <select class="select" disabled={readOnly} value={draftPool} onChange={(e) => setDraftPool((e.currentTarget as HTMLSelectElement).value)}>
                <option value="">{`Default${stepModel ? ` (${stepModel})` : ""}`}</option>
                {dialogPools.map((pool) => <option key={pool.id} value={pool.id}>{pool.displayName}</option>)}
              </select>
            </label>
            {showEffort ? (
              <label class="tk-field">
                <span>Reasoning effort</span>
                <select class="select" disabled={readOnly} value={draftEffort} onChange={(e) => setDraftEffort((e.currentTarget as HTMLSelectElement).value)}>
                  <option value="">{`Task default${effort ? ` (${effort})` : ""}`}</option>
                  {EFFORT_OPTIONS.map((level) => <option key={level} value={level}>{level}</option>)}
                </select>
              </label>
            ) : null}
            {readOnly ? null : (
              <button class="tk-link" type="button" onClick={() => { setDraftAgent(""); setDraftPool(""); setDraftEffort(""); }}>
                Reset to workflow defaults
              </button>
            )}
            {decision || routing?.blocked ? (
              <details class="tk-adv">
                <summary>Why this agent and model <small>source, quota, route, rejected options</small></summary>
                {decision ? (
                  <dl class="tk-kv">
                    <dt>Source</dt><dd>{sourceLabel(decision.source)}</dd>
                    <dt>Quota</dt><dd>{quotaLabel(decision.quotaState)}</dd>
                    <dt>Route</dt><dd class="mono">{`${decision.harness}/${decision.modelPoolId} · ${decision.provider}/${decision.configuredModel}`}</dd>
                    <dt>Reason</dt><dd>{decision.reason}</dd>
                  </dl>
                ) : null}
                {routing?.blocked ? <p class="tk-plan-meta">{routing.blocked.reason}</p> : null}
                {decision?.rejected.length ? (
                  <>
                    <h3 class="tk-rh">Rejected options</h3>
                    <ul class="tk-rej">
                      {decision.rejected.map((entry) => (
                        <li key={`${entry.toolId}:${entry.modelPoolId}:${entry.reason}`}>
                          <span class="mono">{`${entry.toolId} / ${entry.modelPoolId}`}</span>
                          <span>{`${entry.reason}${entry.detail ? `: ${entry.detail}` : ""}`}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : null}
              </details>
            ) : null}
          </div>
          <div class="tk-dialog-foot">
            {readOnly ? (
              <button class="btn" value="cancel">Close</button>
            ) : (
              <>
                <button class="btn" type="button" onClick={() => void requestClose()}>Cancel</button>
                <button class="btn btn-primary" value="save">Save</button>
              </>
            )}
          </div>
        </form>
      </dialog>
    </>
  );
}
