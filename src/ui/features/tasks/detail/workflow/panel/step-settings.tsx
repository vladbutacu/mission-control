import {
  effectiveTaskEffort,
  modelPoolDisplayName,
  preferredStepAgent,
  preferredStepModelPool,
  resolvedStepAgent,
  stepAgentCapacityNote,
  stepRunModelPoolId,
  ui,
  workflowStepAgent
} from "@ui/app/state.js";
import { StepSettingMenu, type StepSettingOption } from "./step-setting-menu.js";
import { agentVisual, effortBarSpec, type AgentVisual } from "./step-setting-visual.js";
import { AgentLogo, isKnownAgentLogo } from "./agent-logo.js";
import { EFFORT_OPTIONS } from "@ui/features/workflows/options.js";
import { setStepAgent, setStepEffort, setStepModel } from "./step-actions.js";
import type { AgentSummary, HarnessTask, WorkflowSummary } from "@ui/app/types.js";

type WorkflowStep = WorkflowSummary["steps"][string];

function settingSwatch(visual: AgentVisual) {
  return (
    <span class="wf-setting-swatch" style={{ background: visual.color }}>
      {visual.initial}
    </span>
  );
}

function agentLeading(id: string | null | undefined, displayName?: string) {
  if (isKnownAgentLogo(id)) {
    return <AgentLogo id={id} title={displayName ?? id} />;
  }
  return settingSwatch(agentVisual(id, displayName));
}

function settingBars(levels: readonly string[], current: string) {
  return (
    <span class="wf-setting-bars" aria-hidden="true">
      {effortBarSpec(levels, current).map((bar, i) => (
        <i key={i} class={bar.on ? "on" : ""} style={{ height: `${bar.height}px` }} />
      ))}
    </span>
  );
}

/** Agent, model and effort for one step. The only place these three are shown. */
export function StepSettings({
  task,
  step,
  stepId
}: {
  task: HarnessTask;
  step: WorkflowStep;
  stepId: string;
}) {
  const capacityNote = stepAgentCapacityNote(task, stepId);
  const defaultAgent = workflowStepAgent(task, stepId);
  const agents = ui.data?.agents ?? [];
  const agentById = (id: string): AgentSummary | undefined => agents.find((a) => a.id === id);
  const selectedAgent = task.stageAgentOverrides?.[stepId] ?? "";
  const hasAgent = step.agent !== "none";
  const effectiveAgentId = resolvedStepAgent(task, stepId) ?? "";
  const automatic = preferredStepAgent(task, stepId) === "auto";
  const effectiveAgent = agentById(effectiveAgentId);
  const agentTriggerLabel = effectiveAgent?.displayName ?? (effectiveAgentId === "auto" ? "Automatic" : effectiveAgentId || "—");
  const agentOptions: StepSettingOption[] = [
    {
      value: "",
      label: "Workflow default",
      leading: settingSwatch({ color: "var(--ink-faint)", initial: "·" }),
      meta: defaultAgent ? (agentById(defaultAgent)?.displayName ?? defaultAgent) : undefined
    },
    ...agents.map((a) => ({
      value: a.id,
      label: a.displayName,
      leading: agentLeading(a.id, a.displayName)
    }))
  ];

  const effortLevels = EFFORT_OPTIONS;
  const showEffort = hasAgent && (automatic || Boolean(effectiveAgent?.supportsEffort));
  const selectedEffort = task.stageEffortOverrides?.[stepId] ?? "";
  const effectiveEffort = effectiveTaskEffort(task, stepId) ?? "";
  const effortOptions: StepSettingOption[] = [
    {
      value: "",
      label: "Task default",
      leading: settingBars(effortLevels, effectiveEffort),
      meta: effectiveEffort || undefined
    },
    ...effortLevels.map((level) => ({
      value: level,
      label: level,
      leading: settingBars(effortLevels, level)
    }))
  ];

  // Model recorded on the run that executed this step (completed or active);
  // falls back to the live run only for the step currently in flight.
  const stepModel = modelPoolDisplayName(stepRunModelPoolId(task, stepId));
  // Specific models (those that pin a --model). The no-arg "default" pool is
  // excluded — it is what "" (Default) resolves to, so listing it would duplicate.
  const stepModelPools = (ui.data?.agentConfig?.pools ?? []).filter(
    (p) => (automatic ? ui.data?.agentConfig?.tools.some(tool => tool.id === p.toolId && tool.enabled) : p.toolId === effectiveAgentId) && p.enabled && p.modelArgs.length > 0
  );
  const selectedModelPool = task.stageModelPoolOverrides?.[stepId] ?? "";
  const workflowModelPool = preferredStepModelPool(task, stepId);
  const effectiveModelPoolId = selectedModelPool || workflowModelPool || "";
  const chosenPool = stepModelPools.find((p) => p.id === effectiveModelPoolId);
  const modelTriggerLabel = chosenPool?.displayName ?? stepModel ?? "default";
  const modelOptions: StepSettingOption[] = [
    {
      value: "",
      label: "Default",
      leading: settingSwatch({ color: "var(--ink-faint)", initial: "·" }),
      meta: stepModel ?? undefined
    },
    ...stepModelPools.map((p) => ({
      value: p.id,
      label: p.displayName,
      leading: settingSwatch({
        color: "var(--ink-faint)",
        initial: (p.displayName[0] ?? "·").toUpperCase()
      })
    }))
  ];
  const showModelMenu = hasAgent && (stepModelPools.length > 0 || Boolean(selectedModelPool));

  return (
    <div class="wf-settings-core" role="group" aria-label="Agent settings">
      <div class="wf-setting-cell">
        <span class="k">Agent</span>
        <span class="v">
          {hasAgent ? (
            <StepSettingMenu
              label="Agent for this step"
              heading="Agent for this step"
              options={agentOptions}
              selected={selectedAgent}
              triggerLeading={agentLeading(effectiveAgentId, effectiveAgent?.displayName)}
              triggerLabel={agentTriggerLabel}
              onSelect={(value) => void setStepAgent(task.id, stepId, value)}
            />
          ) : (
            <span class="mono">—</span>
          )}
          {capacityNote ? <span class="muted wf-agent-capacity">{capacityNote}</span> : null}
        </span>
      </div>
      {showModelMenu || stepModel ? (
        <div class="wf-setting-cell">
          <span class="k">Model</span>
          <span class="v">
            {showModelMenu ? (
              <StepSettingMenu
                label="Model for this step"
                heading="Model for this step"
                options={modelOptions}
                selected={selectedModelPool}
                triggerLeading={settingSwatch({ color: "var(--ink-faint)", initial: "·" })}
                triggerLabel={modelTriggerLabel}
                onSelect={(value) => void setStepModel(task.id, stepId, value)}
              />
            ) : (
              <span class="mono">{stepModel}</span>
            )}
          </span>
        </div>
      ) : null}
      {showEffort ? (
        <div class="wf-setting-cell">
          <span class="k">Effort</span>
          <span class="v">
            <StepSettingMenu
              label="Reasoning effort for this step"
              heading="Reasoning effort"
              options={effortOptions}
              selected={selectedEffort}
              triggerLeading={settingBars(effortLevels, effectiveEffort)}
              triggerLabel={effectiveEffort || "default"}
              onSelect={(value) => void setStepEffort(task.id, stepId, value)}
            />
          </span>
        </div>
      ) : null}
    </div>
  );
}
