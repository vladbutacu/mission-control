import type { AgentConfigBundle } from "./config/types.ts";
import type { ToolExtension } from "./extensions/types.ts";
import type { RouteRequest, RoutingExplanation } from "./config/optimizer.ts";
import type { ToolId, ModelPoolId, EffortLevel } from "../types.ts";
import { poolSupportsEffort, type RouteResult } from "./config/optimizer.ts";

/** A fully resolved routing decision: a concrete tool + model pool for a role. */
export interface ResolvedRouting {
  toolId: ToolId;
  modelPoolId: ModelPoolId;
  preferred: ToolId;
  source: "preferred" | "optimizer-fallback" | "pin" | "quality-exception";
  supportsEffort: boolean;
  effectiveEffort?: EffortLevel;
  /** Resolved extension ids to enable for this launch. */
  extensions: string[];
  /** Full extension entries for launch injection. */
  extensionEntries: ToolExtension[];
  /** Human-readable routing decision from the optimizer. */
  routeReason?: string;
  request?: RouteRequest;
  explanation?: RoutingExplanation;
}

export function routingFromResult(
  bundle: AgentConfigBundle,
  preferred: ToolId,
  routed: RouteResult,
  extensions: string[],
  extensionEntries: ResolvedRouting["extensionEntries"],
  source: ResolvedRouting["source"]
): ResolvedRouting {
  return {
    toolId: routed.toolId,
    modelPoolId: routed.modelPoolId,
    preferred,
    source,
    supportsEffort: poolSupportsEffort(
      bundle.tools.find((tool) => tool.id === routed.toolId)!,
      bundle.pools.find((pool) => pool.id === routed.modelPoolId)!
    ),
    ...(routed.effectiveEffort ? { effectiveEffort: routed.effectiveEffort } : {}),
    extensions,
    extensionEntries,
    explanation: routed.explanation,
    routeReason: routed.reason
  };
}
