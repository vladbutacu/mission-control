import type { HarnessSettings } from "../../settings.ts";
import { isEffortLevel, type EffortLevel } from "../../types.ts";
import type { AgentConfigBundle } from "./types.ts";

export interface AiPreference {
  toolId?: string;
  modelPoolId?: string;
  effort?: EffortLevel;
}

export const AI_OPERATIONS = {
  intake: "Ticket classification",
  quickstarts: "Quick starts",
  "quality-gate": "Quality gate generation",
  "merge-request": "Pull request and merge request drafting",
  terminal: "Agent terminal"
} as const;

export function workflowEffortKey(workflowId: string, stepId: string): string {
  return `workflow:${workflowId}:${stepId}`;
}

export function parseAiPreference(value: unknown): AiPreference {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("AI settings must be an object.");
  }
  const { toolId, modelPoolId, effort, ...unknown } = value as Record<string, unknown>;
  if (Object.keys(unknown).length > 0) throw new Error("Unknown AI setting.");
  if (toolId !== undefined && (typeof toolId !== "string" || !toolId.trim())) throw new Error("Invalid tool.");
  if (modelPoolId !== undefined && (typeof modelPoolId !== "string" || !modelPoolId.trim())) throw new Error("Invalid model.");
  if (effort !== undefined && !isEffortLevel(effort)) throw new Error("Invalid reasoning effort.");
  return {
    ...(typeof toolId === "string" ? { toolId } : {}),
    ...(typeof modelPoolId === "string" ? { modelPoolId } : {}),
    ...(isEffortLevel(effort) ? { effort } : {})
  };
}

export function effectiveAiPreference(
  settings: HarnessSettings,
  config: AgentConfigBundle,
  operation: string,
  launch?: AiPreference,
  legacy?: AiPreference
): AiPreference & { toolId: string } {
  const local = settings.aiPreferences?.[operation];
  const defaults = settings.aiPreferences?.["default"];
  const toolId = launch?.toolId ?? local?.toolId ??
    (!local && !defaults ? legacy?.toolId : undefined) ?? settings.defaultAgent;
  const localModel = config.pools.find((pool) => pool.id === local?.modelPoolId);
  const localModelApplies = !launch?.toolId || launch.toolId === (local?.toolId ?? localModel?.toolId);
  const modelPoolId = launch?.modelPoolId ?? (localModelApplies ? local?.modelPoolId : undefined) ??
    appModelPoolForTool(settings, config, toolId);
  const effort = config.tools.find((tool) => tool.id === toolId)?.supportsEffort
    ? launch?.effort ?? local?.effort ?? defaults?.effort ?? legacy?.effort
    : undefined;
  return { toolId, ...(modelPoolId ? { modelPoolId } : {}), ...(effort ? { effort } : {}) };
}

export function appModelPoolForTool(settings: HarnessSettings, config: AgentConfigBundle, toolId: string): string | undefined {
  const id = settings.aiPreferences?.["default"]?.modelPoolId;
  if (!id) return undefined;
  const pool = config.pools.find((entry) => entry.id === id);
  return (pool ? pool.toolId === toolId : toolId === settings.defaultAgent) ? id : undefined;
}
