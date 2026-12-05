import { AgentOption } from "@ui/shared/components/agent-option.js";
import { missionControlFirst } from "@ui/shared/agent-options.js";
import { effectiveAiPreference, jobTier, type AiPreference } from "../../../../core/agents/config/preferences.ts";
import type { AgentConfigBundle } from "../../../../core/agents/config/types.ts";
import type { HarnessSettings } from "../../../../core/settings.ts";
import { EFFORT_LEVELS, isEffortLevel } from "../../../../core/types.ts";
import { modelLabel, TIER_NAME } from "./tiers.js";

interface ChoiceEditorProps {
  config: AgentConfigBundle;
  settings: HarnessSettings;
  operation: string;
  draft: AiPreference;
  change: (choice: AiPreference) => void;
  disabled: boolean;
  /** Pools hidden because a tool override supersedes them. */
  hiddenPoolIds?: ReadonlySet<string>;
}

export function ChoiceEditor({ config, settings, operation, draft, change, disabled, hiddenPoolIds }: ChoiceEditorProps) {
  const base = { ...settings, aiPreferences: Object.fromEntries(
    Object.entries(settings.aiPreferences ?? {}).filter(([key]) => key !== operation)
  ) };
  const effective = effectiveAiPreference(base, config, operation, draft);
  const tool = config.tools.find((entry) => entry.id === effective.toolId);
  const pools = config.pools.filter((pool) => tool?.enabled && pool.toolId === effective.toolId && pool.enabled && !hiddenPoolIds?.has(pool.id) &&
    (operation === "terminal" || pool.capabilities.includes("author"))
  );
  const inherited = effectiveAiPreference(base, config, operation, draft.toolId ? { toolId: draft.toolId } : undefined);
  const label = (id: string) => config.tools.find((entry) => entry.id === id)?.displayName ?? id;
  const inheritedPool = config.pools.find((pool) => pool.id === inherited.modelPoolId);
  const inheritedModel = inheritedPool ? modelLabel(inheritedPool) : inherited.modelPoolId;
  const inheritedToolId = effectiveAiPreference(base, config, operation).toolId;
  const workflowAuthor = operation === "merge-request" && !settings.aiPreferences?.["default"] &&
    !settings.aiPreferences?.["light"] && !draft.modelPoolId && !draft.effort;
  const tierName = TIER_NAME[jobTier(settings, operation)];
  const origin = () => {
    return `Same as ${tierName}`;
  };
  function pickTool(toolId: string): void {
    const nextTool = toolId || inheritedToolId;
    const pool = pools.find((entry) => entry.id === draft.modelPoolId && entry.toolId === nextTool);
    change({
      ...(toolId ? { toolId } : {}),
      ...(pool ? { modelPoolId: pool.id } : {}),
      ...(draft.effort && config.tools.find((entry) => entry.id === nextTool)?.supportsEffort
        ? { effort: draft.effort } : {})
    });
  }

  return (
    <>
      <label class="settings-field"><span>Agent</span>
        <select class="select settings-control agent-picker" aria-label="Agent" value={draft.toolId ?? ""} disabled={disabled}
          onChange={(event) => pickTool(event.currentTarget.value)}>
          <option value="">{workflowAuthor ? "Workflow author" : `${origin()} (${label(inheritedToolId)})`}</option>
          {missionControlFirst(config.tools).filter((entry) => (operation !== "terminal" || entry.adapter !== "acp") || entry.id === draft.toolId)
            .map((entry) => <AgentOption value={entry.id} key={entry.id} disabled={!entry.enabled}>{entry.displayName}</AgentOption>)}
          {draft.toolId && !config.tools.some((entry) => entry.id === draft.toolId) &&
            <option disabled value={draft.toolId}>{draft.toolId} (unavailable)</option>}
        </select></label>
      <label class="settings-field"><span>Model</span>
      <select class="select settings-control" aria-label="Model" value={draft.modelPoolId ?? ""} disabled={disabled}
        onChange={(event) => {
          const { modelPoolId: _model, ...rest } = draft;
          const modelPoolId = event.currentTarget.value;
          change(modelPoolId ? { ...rest, modelPoolId } : rest);
        }}>
        <option value="">{inheritedModel ? `${origin()} (${inheritedModel})` : "Automatic model"}</option>
        {pools.map((pool) => <option value={pool.id} key={pool.id}>{modelLabel(pool)}</option>)}
        {draft.modelPoolId && !pools.some((pool) => pool.id === draft.modelPoolId) &&
          <option disabled value={draft.modelPoolId}>{draft.modelPoolId} (unavailable)</option>}
      </select></label>
      <label class="settings-field"><span>Reasoning effort</span>
      <select class="select settings-control" aria-label="Reasoning effort" value={draft.effort ?? ""}
        disabled={disabled || (!tool?.supportsEffort && !draft.effort)}
        onChange={(event) => {
          const { effort: _effort, ...rest } = draft;
          const effort = event.currentTarget.value;
          change(isEffortLevel(effort) ? { ...rest, effort } : rest);
        }}>
        <option value="">{tool?.supportsEffort
          ? inherited.effort ? `${origin()} (${inherited.effort})`
            : workflowAuthor ? "Workflow default (low)" : "Provider default"
          : "Effort unavailable for this tool"}</option>
        {EFFORT_LEVELS.map((effort) => <option value={effort} key={effort} disabled={!tool?.supportsEffort}>{effort}</option>)}
      </select></label>
    </>
  );
}
