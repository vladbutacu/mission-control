import type { RouteRequest } from "./config/optimizer.ts";
import type { AgentConfigBundle } from "./config/types.ts";
import { supersededPoolsForRouting } from "./detect/index.ts";
import { resolveInstalledToolIds } from "./runtime/installed.ts";
import { unavailableToolsForRouting } from "./provider-conditions.ts";
import { capabilityForWorkflowStep } from "./capability-profiles/index.ts";
import type { EffortLevel, ToolId } from "../types.ts";
import type { WorkflowDefinition } from "../workflows/index.ts";
import { stepRunnerMode } from "../workflows/index.ts";

/** Capability a model pool must advertise for a workflow role. */
export function roleCapability(stepAgent: string | undefined): string {
  return stepAgent === "reviewer" ? "reviewer" : "author";
}

export function buildRouteRequest(
  capability: string,
  workflowId: string,
  step: WorkflowDefinition["steps"][string] | undefined,
  preferred: ToolId,
  desiredEffort?: EffortLevel
): RouteRequest {
  const stepCapability = step ? capabilityForWorkflowStep(workflowId, step) : undefined;
  const minimumReasoningClass = step?.minimumReasoningClass ?? stepCapability?.minimumReasoningClass;
  const resolvedEffort = desiredEffort ?? step?.effort;
  return {
    role: capability,
    capability,
    preferredToolId: preferred,
    ...(step ? { executionMode: stepRunnerMode(step) } : {}),
    ...(minimumReasoningClass ? { minimumReasoningClass } : {}),
    ...(resolvedEffort ? { desiredEffort: resolvedEffort } : {}),
    ...(stepCapability?.requiredFeatures ? { requiredFeatures: stepCapability.requiredFeatures } : {})
  };
}

export interface EnrichRouteRequestOptions {
  /** Explicit runtime evidence for deterministic callers such as tests. */
  installedToolIds?: Set<ToolId>;
  unavailableToolIds?: Set<ToolId>;
  supersededPoolIds?: Set<string>;
  resolveInstalledToolIds?: typeof resolveInstalledToolIds;
}

/** Resolve runtime eligibility once, outside the optimizer's candidate loop. */
export async function enrichRouteRequest(
  root: string,
  bundle: AgentConfigBundle,
  base: RouteRequest,
  cwd?: string,
  options: EnrichRouteRequestOptions = {}
): Promise<RouteRequest> {
  const probeCwd = cwd ?? root;
  const [installedToolIds, unavailableToolIds, supersededPoolIds] = await Promise.all([
    options.installedToolIds ?? (options.resolveInstalledToolIds ?? resolveInstalledToolIds)(bundle.tools, probeCwd),
    options.unavailableToolIds ?? unavailableToolsForRouting(root),
    // Detection must never block routing: on any failure nothing is superseded.
    options.supersededPoolIds ??
      supersededPoolsForRouting(root, bundle.tools, bundle.pools, cwd).catch(() => new Set<string>())
  ]);
  return {
    ...base,
    installedToolIds,
    unavailableToolIds,
    supersededPoolIds
  };
}
