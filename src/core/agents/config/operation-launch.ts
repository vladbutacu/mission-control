import { unattendedTool } from "../../../runners/unattended.ts";
import { loadHarnessSettings } from "../../settings.ts";
import type { EffortLevel } from "../../types.ts";
import { enrichRouteRequest } from "../stage-routing.ts";
import { loadAgentConfig } from "./store.ts";
import { loadUsageSnapshots } from "./usage-store.ts";
import { formatNoRouteMessage, routeAgent, validatePinnedPool } from "./optimizer.ts";
import { effectiveAiPreference, jobTier, type AiPreference } from "./preferences.ts";
import type { ResolvedLaunch } from "./launch.ts";

export async function resolveOperationLaunch(
  root: string,
  operation: string,
  options?: { legacy?: AiPreference; launch?: AiPreference; autoFallback?: boolean; cwd?: string }
): Promise<ResolvedLaunch & { effort?: EffortLevel }> {
  const [settings, configured, usage] = await Promise.all([
    loadHarnessSettings(root), loadAgentConfig(root), loadUsageSnapshots(root)
  ]);
  const unattended = operation.startsWith("autonomy:");
  const bundle = unattended ? { ...configured, tools: configured.tools.map(unattendedTool) } : configured;
  const choice = effectiveAiPreference(settings, bundle, operation, options?.launch, options?.legacy);
  const preferredToolId = choice.toolId;
  const light = jobTier(settings, operation) === "light" ? settings.aiPreferences?.["light"] : undefined;
  const pinned = options?.launch?.modelPoolId ?? settings.aiPreferences?.[operation]?.modelPoolId ??
    (light?.toolId === preferredToolId || bundle.pools.some(p => p.id === light?.modelPoolId && p.toolId === preferredToolId)
      ? light?.modelPoolId : undefined);
  const preferredPoolId = operation === "intake" && choice.modelPoolId !== pinned ? choice.modelPoolId : undefined;
  if (preferredPoolId) delete choice.modelPoolId;
  // A tool, model or effort pinned by the job or by the Light jobs tier is a choice, so routing may not swap it.
  const lightPin = light?.toolId;
  const allowFallback = options?.autoFallback && !options.launch?.toolId &&
    !settings.aiPreferences?.[operation]?.toolId && !lightPin && !choice.modelPoolId && !choice.effort;
  const request = await enrichRouteRequest(root, bundle, {
    role: "author", capability: "author", preferredToolId,
    ...(preferredPoolId ? { preferredPoolId } : {}),
    ...(unattended ? { executionMode: "plan" as const } : {}),
    ...(operation === "intake" ? { target: "light", maximum: "advanced", executionMode: "classify" } : {})
  }, options?.cwd);
  if (!allowFallback && request.installedToolIds) {
    request.installedToolIds = new Set([...request.installedToolIds].filter(id => id === preferredToolId));
  }
  const routed = choice.modelPoolId ? undefined : routeAgent(bundle, usage, request);
  const toolId = routed && allowFallback ? routed.toolId : preferredToolId;
  const tool = bundle.tools.find((entry) => entry.id === toolId);
  let pool;
  if (choice.modelPoolId) {
    const validation = validatePinnedPool(bundle, usage, request, toolId, choice.modelPoolId);
    if (!validation.ok) {
      throw new Error(`${validation.detail} Check Settings → Agents for "${operation}".`);
    }
    pool = validation.pool;
  } else if (routed?.toolId === toolId) {
    pool = bundle.pools.find((entry) => entry.id === routed.modelPoolId);
  }
  if (!tool || !pool) {
    if (allowFallback) throw new Error(formatNoRouteMessage(bundle, "author", usage, request));
    throw new Error(`No eligible model pool for tool "${toolId}" (role "author"). Check Settings → Agents for "${operation}".`);
  }
  return { tool, pool, ...(choice.effort && tool.supportsEffort ? { effort: choice.effort } : {}) };
}
