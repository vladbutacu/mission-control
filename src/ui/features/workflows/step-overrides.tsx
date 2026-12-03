import { useState } from "preact/hooks";
import { appModelPoolForTool, workflowEffortKey } from "../../../core/agents/config/preferences.ts";
import { EFFORT_LEVELS } from "../../../core/types.ts";
import type { AgentConfigBundle } from "../../../core/agents/config/types.ts";
import { api } from "@ui/data/api.js";
import { ui } from "@ui/app/state.js";
import { toast } from "@ui/overlays/toast.js";
import type { WorkflowSummary } from "@ui/app/types.js";
import { resolveWorkflowStepId } from "./step-selection.js";

function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

function stepLabel(id: string): string {
  return id.replace(/_/g, " ");
}

export function WorkflowStepOverrides({ config, workflow }: { config: AgentConfigBundle; workflow: WorkflowSummary }) {
  const workflows = ui.data?.workflows ?? [];
  const steps = workflow
    ? Object.entries(workflow.steps).filter(([, step]) => step.agent !== "none")
    : [];
  const [selectedStepId, setSelectedStepId] = useState(steps[0]?.[0] ?? "");
  const stepId = resolveWorkflowStepId(steps.map(([id]) => id), selectedStepId);
  const selectedKey = workflow && stepId ? `${workflow.id}:${stepId}` : "";
  const selectedStep = workflow?.steps[stepId];
  const selectedAgent = selectedKey ? ui.data?.stageAgentOverrides?.[selectedKey] ?? "" : "";
  const settings = ui.data?.settings;
  const workflowDefaultAgent = selectedStep?.agent === "author"
    ? workflow?.defaults.author
    : selectedStep?.agent === "reviewer"
      ? workflow?.defaults.reviewer
      : undefined;
  const effortKey = workflow && stepId ? workflowEffortKey(workflow.id, stepId) : "";
  const selectedEffort = settings?.aiPreferences?.[effortKey]?.effort ?? "";
  const inheritedEffort = selectedStep?.effort ?? workflow?.defaults.effort ?? settings?.aiPreferences?.["default"]?.effort;
  const [savingEffort, setSavingEffort] = useState(false);
  const selectedPool = selectedKey ? ui.data?.stageModelPoolOverrides?.[selectedKey] ?? "" : "";
  const ambiguousAgents = ui.data?.ambiguousStageAgentOverrides ?? {};
  const ambiguousPools = ui.data?.ambiguousStageModelPoolOverrides ?? {};
  const workflowsWithStep = (step: string) => workflows.filter((entry) => {
    const candidate = entry.steps[step];
    return candidate !== undefined && candidate.agent !== "none";
  });
  const effectiveAgent = selectedAgent || (workflowDefaultAgent === "auto"
    ? settings?.defaultAgent ?? "grok"
    : workflowDefaultAgent ?? selectedStep?.agent);
  const inheritedPoolId = settings && effectiveAgent ? appModelPoolForTool(settings, config, effectiveAgent) : undefined;
  const inheritedPool = config.pools.find((pool) => pool.id === inheritedPoolId)?.displayName ?? inheritedPoolId;
  const canSetEffort = selectedStep?.kind !== "create_merge_request" && selectedStep?.kind !== "terminal" &&
    config.tools.some((tool) => tool.id === effectiveAgent && tool.supportsEffort);
  const capability = selectedStep?.agent === "reviewer" || selectedStep?.kind === "review" ? "reviewer" : "author";
  const pools = config.pools.filter((pool) =>
    pool.id === selectedPool || (pool.enabled && pool.toolId === effectiveAgent && pool.capabilities.includes(capability))
  );

  async function saveEffort(effort: string): Promise<void> {
    setSavingEffort(true);
    try {
      await api(`/api/settings/ai/${encodeURIComponent(effortKey)}`, {
        method: "PUT", body: JSON.stringify(effort ? { effort } : {})
      });
      refresh();
      toast("Workflow effort saved.", { tone: "success" });
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save workflow effort.", { tone: "error" });
    } finally {
      setSavingEffort(false);
    }
  }

  async function save(poolId: string): Promise<void> {
    if (!workflow || !stepId) return;
    try {
      await api(`/api/settings/stage-model-pools/${encodeURIComponent(stepId)}`, {
        method: "POST",
        body: JSON.stringify({ workflowId: workflow.id, poolId })
      });
      toast("Workflow model default saved.", { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save workflow model default.", { tone: "error" });
    }
  }

  async function saveAgent(agent: string): Promise<void> {
    if (!workflow || !stepId) return;
    try {
      await api(`/api/settings/stage-agents/${encodeURIComponent(stepId)}`, {
        method: "POST",
        body: JSON.stringify({ workflowId: workflow.id, agent })
      });
      toast("Workflow agent default saved.", { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save workflow agent default.", { tone: "error" });
    }
  }

  async function clear(): Promise<void> {
    if (!workflow || !stepId) return;
    try {
      await api(`/api/settings/stage-model-pools/${encodeURIComponent(stepId)}?workflowId=${encodeURIComponent(workflow.id)}`, {
        method: "DELETE"
      });
      toast("Workflow model default cleared.", { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not clear workflow model default.", { tone: "error" });
    }
  }

  async function clearAgent(): Promise<void> {
    if (!workflow || !stepId) return;
    try {
      await api(`/api/settings/stage-agents/${encodeURIComponent(stepId)}?workflowId=${encodeURIComponent(workflow.id)}`, {
        method: "DELETE"
      });
      toast("Workflow agent default cleared.", { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not clear workflow agent default.", { tone: "error" });
    }
  }

  async function adopt(step: string, targetWorkflowId: string): Promise<void> {
    try {
      await api(`/api/settings/stage-model-pools/${encodeURIComponent(step)}/adopt-legacy`, {
        method: "POST",
        body: JSON.stringify({ workflowId: targetWorkflowId })
      });
      toast(`Adopted legacy default for ${targetWorkflowId}.`, { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not adopt legacy model default.", { tone: "error" });
    }
  }

  async function adoptAgent(step: string, targetWorkflowId: string): Promise<void> {
    try {
      await api(`/api/settings/stage-agents/${encodeURIComponent(step)}/adopt-legacy`, {
        method: "POST",
        body: JSON.stringify({ workflowId: targetWorkflowId })
      });
      toast(`Adopted legacy agent default for ${targetWorkflowId}.`, { tone: "success" });
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not adopt legacy agent default.", { tone: "error" });
    }
  }

  return (
    <section class="settings-section" data-settings-panel="workflow-defaults">
      <div class="catalog-section-label">Step overrides</div>
      <p class="settings-note">These operator overrides apply to {workflow.name}. Changes save immediately. Workflow definition defaults and YAML step requirements remain independent.</p>
      {steps.length ? (
      <>
      <div class="settings-row">
        <div class="settings-row-copy">
          <div class="settings-row-label">Workflow step</div>
          <div class="settings-row-desc">Validated against this workflow and agent capability.</div>
        </div>
        <div class="settings-row-control">
          <select class="select settings-control" aria-label="Workflow step" value={stepId} onChange={(event) => setSelectedStepId(event.currentTarget.value)}>
            {steps.map(([id]) => <option key={id} value={id}>{stepLabel(id)}</option>)}
          </select>
        </div>
      </div>
      <div class="settings-row">
        <div class="settings-row-copy">
          <div class="settings-row-label">Agent override</div>
          <div class="settings-row-desc">The tool assigned to this workflow step.</div>
        </div>
        <div class="settings-row-control">
          <select class="select settings-control" aria-label="Agent override for workflow step" value={selectedAgent} onChange={(event) => void (event.currentTarget.value ? saveAgent(event.currentTarget.value) : clearAgent())}>
            <option value="">Workflow default ({effectiveAgent && !selectedAgent ? effectiveAgent : selectedStep?.agent})</option>
            {config.tools.map((tool) => <option key={tool.id} value={tool.id} disabled={!tool.enabled}>{tool.displayName} ({tool.id})</option>)}
          </select>
          <button class="btn btn-sm btn-ghost" type="button" aria-label="Clear agent override" disabled={!selectedAgent} onClick={() => void clearAgent()}>Clear</button>
        </div>
      </div>
      <div class="settings-row">
        <div class="settings-row-copy">
          <div class="settings-row-label">Model override</div>
          <div class="settings-row-desc">Only enabled pools compatible with the resolved agent and role.</div>
        </div>
        <div class="settings-row-control">
          <select class="select settings-control" aria-label="Model override for workflow step" value={selectedPool} onChange={(event) => void (event.currentTarget.value ? save(event.currentTarget.value) : clear())}>
            <option value="">{inheritedPool ? `App default (${inheritedPool})` : "Automatic model"}</option>
            {pools.map((pool) => <option key={pool.id} value={pool.id} disabled={!pool.enabled || pool.toolId !== effectiveAgent || !pool.capabilities.includes(capability)}>{pool.displayName} ({pool.id})</option>)}
          </select>
          <button class="btn btn-sm btn-ghost" type="button" aria-label="Clear model override" disabled={!selectedPool} onClick={() => void clear()}>Clear</button>
        </div>
      </div>
      {canSetEffort || selectedEffort ? (
        <div class="settings-row">
          <div class="settings-row-copy">
            <div class="settings-row-label">Reasoning effort override</div>
          </div>
          <div class="settings-row-control">
            <select class="select settings-control" aria-label="Reasoning effort override for workflow step" value={selectedEffort}
              disabled={savingEffort} onChange={(event) => void saveEffort(event.currentTarget.value)}>
              <option value="">{canSetEffort ? `Inherit (${inheritedEffort ?? "provider default"})` : "Effort unavailable for this tool"}</option>
              {EFFORT_LEVELS.map((effort) => <option value={effort} key={effort} disabled={!canSetEffort}>{effort}</option>)}
            </select>
          </div>
        </div>
      ) : null}
      </>
      ) : <p class="settings-note">This workflow has no agent-enabled steps to override.</p>}
      {Object.entries(ambiguousAgents).map(([step, agent]) => (
        <div class="settings-row" key={`agent:${step}`}>
          <div class="settings-row-copy">
            <div class="settings-row-label">Legacy step-only agent: {step}</div>
            <div class="settings-row-desc">{agent} needs a workflow choice before it can be adopted. These targets contain the step:</div>
          </div>
          <div class="settings-row-control">
            {workflowsWithStep(step).length ? workflowsWithStep(step).map((entry) => (
                <button class="btn btn-sm" type="button" key={entry.id} onClick={() => void adoptAgent(step, entry.id)}>Adopt for {entry.name}</button>
              )) : <span class="muted">No current workflow has an agent-enabled step with this id.</span>}
          </div>
        </div>
      ))}
      {Object.entries(ambiguousPools).map(([step, poolId]) => (
        <div class="settings-row" key={`pool:${step}`}>
          <div class="settings-row-copy">
            <div class="settings-row-label">Legacy step-only default: {step}</div>
            <div class="settings-row-desc">{poolId} needs a workflow choice before it can be validated and adopted. These targets contain the step:</div>
          </div>
          <div class="settings-row-control">
            {workflowsWithStep(step).length ? workflowsWithStep(step).map((entry) => (
                <button class="btn btn-sm" type="button" key={entry.id} onClick={() => void adopt(step, entry.id)}>Adopt for {entry.name}</button>
              )) : <span class="muted">No current workflow has an agent-enabled step with this id.</span>}
          </div>
        </div>
      ))}
    </section>
  );
}
