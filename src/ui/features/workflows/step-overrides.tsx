import { AgentOption } from "@ui/shared/components/agent-option.js";
import { missionControlFirst } from "@ui/shared/agent-options.js";
import { useState } from "preact/hooks";
import { appModelPoolForTool, workflowEffortKey } from "../../../core/agents/config/preferences.ts";
import { EFFORT_LEVELS } from "../../../core/types.ts";
import type { AgentConfigBundle } from "../../../core/agents/config/types.ts";
import { api } from "@ui/data/api.js";
import { ui } from "@ui/app/state.js";
import { toast } from "@ui/overlays/toast.js";
import type { WorkflowSummary } from "@ui/app/types.js";
import { EditDialog, EditField, EditGroup } from "@ui/shared/components/edit-dialog.js";
import { EditRow, EditRowList } from "@ui/shared/components/edit-row.js";
import { kindLabel } from "./options.js";

function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

const enc = encodeURIComponent;

interface StepState {
  agent: string;
  pool: string;
  effort: string;
}

/** What one agent-enabled step resolves to, and what the operator has overridden. */
function resolveStep(config: AgentConfigBundle, workflow: WorkflowSummary, stepId: string, agentOverride: string) {
  const settings = ui.data?.settings;
  const step = workflow.steps[stepId];
  const workflowDefault = step?.agent === "author" ? workflow.defaults.author : step?.agent === "reviewer" ? workflow.defaults.reviewer : undefined;
  const effectiveAgent = agentOverride || (workflowDefault === "auto" ? settings?.defaultAgent ?? "grok" : workflowDefault ?? step?.agent ?? "");
  const inheritedPoolId = settings && effectiveAgent ? appModelPoolForTool(settings, config, effectiveAgent) : undefined;
  const inheritedPool = config.pools.find((pool) => pool.id === inheritedPoolId)?.displayName ?? inheritedPoolId;
  const inheritedEffort = step?.effort ?? workflow.defaults.effort ?? settings?.aiPreferences?.["default"]?.effort;
  const canSetEffort =
    step?.kind !== "create_merge_request" && step?.kind !== "terminal" &&
    config.tools.some((tool) => tool.id === effectiveAgent && tool.supportsEffort);
  const capability = step?.agent === "reviewer" || step?.kind === "review" ? "reviewer" : "author";
  return { step, effectiveAgent, inheritedPool, inheritedEffort, canSetEffort, capability };
}

function currentState(workflow: WorkflowSummary, stepId: string): StepState {
  const key = `${workflow.id}:${stepId}`;
  return {
    agent: ui.data?.stageAgentOverrides?.[key] ?? "",
    pool: ui.data?.stageModelPoolOverrides?.[key] ?? "",
    effort: ui.data?.settings?.aiPreferences?.[workflowEffortKey(workflow.id, stepId)]?.effort ?? ""
  };
}

/** Persist the fields that changed, agent first: the model list is validated against the agent. */
async function saveStep(workflow: WorkflowSummary, stepId: string, before: StepState, after: StepState): Promise<void> {
  const body = (extra: object) => JSON.stringify({ workflowId: workflow.id, ...extra });
  const scope = `?workflowId=${enc(workflow.id)}`;
  if (after.agent !== before.agent) {
    await (after.agent
      ? api(`/api/settings/stage-agents/${enc(stepId)}`, { method: "POST", body: body({ agent: after.agent }) })
      : api(`/api/settings/stage-agents/${enc(stepId)}${scope}`, { method: "DELETE" }));
  }
  if (after.pool !== before.pool) {
    await (after.pool
      ? api(`/api/settings/stage-model-pools/${enc(stepId)}`, { method: "POST", body: body({ poolId: after.pool }) })
      : api(`/api/settings/stage-model-pools/${enc(stepId)}${scope}`, { method: "DELETE" }));
  }
  if (after.effort !== before.effort) {
    await api(`/api/settings/ai/${enc(workflowEffortKey(workflow.id, stepId))}`, {
      method: "PUT",
      body: JSON.stringify(after.effort ? { effort: after.effort } : {})
    });
  }
}

function StepOverrideDialog({
  config,
  workflow,
  stepId,
  onClose
}: {
  config: AgentConfigBundle;
  workflow: WorkflowSummary;
  stepId: string | null;
  onClose: () => void;
}) {
  const before = stepId ? currentState(workflow, stepId) : { agent: "", pool: "", effort: "" };
  const [draft, setDraft] = useState<StepState>(before);
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (stepId !== openedFor) {
    // Open with the saved values, never with defaults (a reviewer read that as "lost").
    setOpenedFor(stepId);
    setDraft(before);
    setError(null);
  }
  const r = stepId ? resolveStep(config, workflow, stepId, draft.agent) : null;
  const pools = r
    ? config.pools.filter((pool) => pool.id === draft.pool || (pool.enabled && pool.toolId === r.effectiveAgent && pool.capabilities.includes(r.capability)))
    : [];
  const overridden = Boolean(before.agent || before.pool || before.effort);

  async function save(next: StepState): Promise<void> {
    if (!stepId) return;
    setBusy(true);
    setError(null);
    try {
      await saveStep(workflow, stepId, before, next);
      toast(`Saved ${stepId} for ${workflow.name}.`, { tone: "success" });
      refresh();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditDialog
      open={Boolean(stepId)}
      title={`${stepId ?? ""} · Agent and model`}
      description={`Applies to ${workflow.name} only. The workflow file is not changed.`}
      busy={busy}
      dirty={JSON.stringify(draft) !== JSON.stringify(before)}
      error={error}
      onClose={onClose}
      onSubmit={() => save(draft)}
    >
      {r ? (
        <>
          <EditGroup title="Agent and model">
            <EditField label="Agent" htmlFor="step-override-agent">
              <select
                id="step-override-agent"
                class="select agent-picker"
                aria-label="Agent override for workflow step"
                value={draft.agent}
                onChange={(e) => setDraft({ ...draft, agent: e.currentTarget.value, pool: "" })}
              >
                <option value="">Workflow default ({resolveStep(config, workflow, stepId ?? "", "").effectiveAgent})</option>
                {missionControlFirst(config.tools).map((tool) => (
                  <AgentOption key={tool.id} value={tool.id} disabled={!tool.enabled}>
                    {tool.displayName} ({tool.id})
                  </AgentOption>
                ))}
              </select>
            </EditField>
            <EditField label="Model" htmlFor="step-override-model" hint="Only enabled models of this agent that can do this stage's job.">
              <select
                id="step-override-model"
                class="select"
                aria-label="Model override for workflow step"
                value={draft.pool}
                onChange={(e) => setDraft({ ...draft, pool: e.currentTarget.value })}
              >
                <option value="">{r.inheritedPool ? `App default (${r.inheritedPool})` : "Automatic model"}</option>
                {pools.map((pool) => (
                  <option key={pool.id} value={pool.id} disabled={!pool.enabled || pool.toolId !== r.effectiveAgent || !pool.capabilities.includes(r.capability)}>
                    {pool.displayName} ({pool.id})
                  </option>
                ))}
              </select>
            </EditField>
          </EditGroup>
          {r.canSetEffort || draft.effort ? (
            <EditGroup title="Effort">
              <EditField label="Reasoning effort" htmlFor="step-override-effort">
                <select
                  id="step-override-effort"
                  class="select"
                  aria-label="Reasoning effort override for workflow step"
                  value={draft.effort}
                  onChange={(e) => setDraft({ ...draft, effort: e.currentTarget.value })}
                >
                  <option value="">{r.canSetEffort ? `Inherit (${r.inheritedEffort ?? "provider default"})` : "Effort unavailable for this tool"}</option>
                  {EFFORT_LEVELS.map((effort) => (
                    <option value={effort} key={effort} disabled={!r.canSetEffort}>
                      {effort}
                    </option>
                  ))}
                </select>
              </EditField>
            </EditGroup>
          ) : null}
          {overridden ? (
            <div>
              <button class="btn btn-sm" type="button" aria-label="Clear override" disabled={busy} onClick={() => void save({ agent: "", pool: "", effort: "" })}>
                Clear override
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </EditDialog>
  );
}

function LegacyDialog({
  entry,
  onClose
}: {
  entry: { kind: "agent" | "pool"; step: string; value: string } | null;
  onClose: () => void;
}) {
  const workflows = (ui.data?.workflows ?? []).filter((w) => {
    const candidate = entry ? w.steps[entry.step] : undefined;
    return candidate !== undefined && candidate.agent !== "none";
  });
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = target || workflows[0]?.id || "";

  async function adopt(): Promise<void> {
    if (!entry || !chosen) return;
    setBusy(true);
    setError(null);
    try {
      const kind = entry.kind === "agent" ? "stage-agents" : "stage-model-pools";
      await api(`/api/settings/${kind}/${enc(entry.step)}/adopt-legacy`, { method: "POST", body: JSON.stringify({ workflowId: chosen }) });
      toast(`Adopted the old ${entry.step} setting for ${chosen}.`, { tone: "success" });
      refresh();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditDialog
      open={entry !== null}
      title={entry ? `Old setting for ${entry.step}` : "Old setting"}
      description={entry ? `${entry.value} was saved for every workflow with a ${entry.step} step. Choose the workflow it belongs to.` : undefined}
      primaryLabel="Adopt"
      busy={busy}
      error={error}
      {...(workflows.length ? {} : { readOnly: true })}
      onClose={onClose}
      onSubmit={adopt}
    >
      {workflows.length ? (
        <EditField label="Workflow" htmlFor="legacy-target">
          <select id="legacy-target" class="select" value={chosen} onChange={(e) => setTarget(e.currentTarget.value)}>
            {workflows.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </EditField>
      ) : (
        <p class="edit-field-hint">No current workflow has an agent-enabled step with this id.</p>
      )}
    </EditDialog>
  );
}

/** "Per-step agents & models": one row per agent-enabled step; each opens a dialog that saves together. */
export function WorkflowStepOverrides({ config, workflow }: { config: AgentConfigBundle; workflow: WorkflowSummary }) {
  const steps = Object.entries(workflow.steps).filter(([, step]) => step.agent !== "none");
  const [editing, setEditing] = useState<string | null>(null);
  const [legacy, setLegacy] = useState<{ kind: "agent" | "pool"; step: string; value: string } | null>(null);
  const legacyEntries = [
    ...Object.entries(ui.data?.ambiguousStageAgentOverrides ?? {}).map(([step, value]) => ({ kind: "agent" as const, step, value })),
    ...Object.entries(ui.data?.ambiguousStageModelPoolOverrides ?? {}).map(([step, value]) => ({ kind: "pool" as const, step, value }))
  ];

  return (
    <>
      <EditRowList
        title="Per-step agents & models"
        description={`Overrides for ${workflow.name} only. Click a step to change it.`}
      >
        {steps.length ? (
          steps.map(([id, step]) => {
            const saved = currentState(workflow, id);
            const value = [saved.agent, config.pools.find((p) => p.id === saved.pool)?.displayName ?? saved.pool, saved.effort].filter(Boolean).join(" · ");
            return (
              <EditRow
                key={id}
                label={id}
                mono
                hint={kindLabel(step.kind)}
                value={value || `Inherits ${resolveStep(config, workflow, id, "").effectiveAgent || "default"}`}
                onOpen={() => setEditing(id)}
              />
            );
          })
        ) : (
          <div class="edit-row is-static">
            <span class="edit-row-hint">This workflow has no agent-enabled steps to override.</span>
          </div>
        )}
      </EditRowList>
      {legacyEntries.length ? (
        <EditRowList title="Old step settings" description="Saved before overrides were per workflow. Each needs a workflow.">
          {legacyEntries.map((entry) => (
            <EditRow
              key={`${entry.kind}:${entry.step}`}
              label={entry.step}
              mono
              hint={entry.kind === "agent" ? "Agent" : "Model"}
              value={entry.value}
              onOpen={() => setLegacy(entry)}
            />
          ))}
        </EditRowList>
      ) : null}
      <StepOverrideDialog config={config} workflow={workflow} stepId={editing} onClose={() => setEditing(null)} />
      <LegacyDialog entry={legacy} onClose={() => setLegacy(null)} />
    </>
  );
}
