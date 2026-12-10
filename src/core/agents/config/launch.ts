import { routeIdentity } from "./profile.ts";
import type { ToolId } from "../../types.ts";
import { enrichRouteRequest } from "../stage-routing.ts";
import { loadAgentConfig } from "./store.ts";
import { loadUsageSnapshots } from "./usage-store.ts";
import { routeAgent, validatePinnedPool, type RouteRequest } from "./optimizer.ts";
import type { AgentToolConfig, ModelPoolConfig } from "./types.ts";

export interface ResolvedLaunch {
  tool: AgentToolConfig;
  pool: ModelPoolConfig;
}

/**
 * Resolve the concrete tool + model pool to launch for an explicitly chosen
 * tool id and workflow role. Returns null when the tool is unknown or has no
 * eligible (enabled, non-exhausted) model pool.
 */
export async function resolveRunnerLaunch(
  root: string,
  toolId: ToolId,
  role: string
): Promise<ResolvedLaunch | null> {
  const [bundle, usage] = await Promise.all([loadAgentConfig(root), loadUsageSnapshots(root)]);
  const tool = bundle.tools.find((entry) => entry.id === toolId);
  if (!tool) return null;
  const routeRequest = await enrichRouteRequest(root, bundle, {
    role,
    capability: role,
    preferredToolId: toolId
  });
  const routed = routeAgent(bundle, usage, routeRequest);
  if (!routed || routed.toolId !== toolId) return null;
  const pool = bundle.pools.find((entry) => entry.id === routed.modelPoolId);
  if (!pool) return null;
  return { tool, pool };
}

/** Resolve a launch by explicit tool + model pool ids (exact, no re-selection). */
export async function resolveLaunchByIds(
  root: string,
  toolId: ToolId,
  modelPoolId: string,
  request?: RouteRequest
): Promise<ResolvedLaunch | null> {
  const bundle = await loadAgentConfig(root);
  const tool = bundle.tools.find((entry) => entry.id === toolId);
  const pool = bundle.pools.find((entry) => entry.id === modelPoolId);
  if (!tool || !pool || pool.toolId !== toolId) return null;
  if (request) {
    if (request.selectedIdentity && request.selectedIdentity !== routeIdentity(pool)) {
      throw new Error("Model identity changed before launch. Retry to select a new route.");
    }
    const usage = await loadUsageSnapshots(root);
    const validation = validatePinnedPool(bundle, usage, request, toolId, modelPoolId);
    if (!validation.ok) throw new Error("Route changed before launch: " + validation.detail);
  }
  return { tool, pool };
}
