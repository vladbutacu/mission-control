import { classes, intelligenceOf, parseAssessment, type RoutingTask } from "./assessment.ts";
import { routingHistory } from "./routing-history.ts";
import { loadHarnessSettings } from "../settings.ts";
import { workflowFamilyId, workflowPreference } from "../workflows/preferences.ts";
import { appModelPoolForTool, workflowEffortKey } from "./config/preferences.ts";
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

export async function applyStepPolicy(
  root: string, bundle: AgentConfigBundle, workflow: WorkflowDefinition, stepId: string,
  request: RouteRequest, task: RoutingTask = {}, selectedTool?: string
) {
  const step = workflow.steps[stepId];
  if (!step) return request;
  const settings = await loadHarnessSettings(root);
  const preferredPoolId = appModelPoolForTool(settings, bundle, request.preferredToolId!);
  const explicit = task.stageEffortOverrides?.[stepId] ?? task.effort ??
    workflowPreference(workflow, id => settings.aiPreferences?.[workflowEffortKey(id, stepId)]?.effort);
  const assessment = parseAssessment(task.assessment);
  const capability = capabilityForWorkflowStep(workflowFamilyId(workflow), step);
  const review = step.kind === "review" || step.agent === "reviewer";
  const planning = step.id === "plan" || step.id === task.workflowRun?.reviewPolicy?.planningStepId ||
    capability.primary === "technical-investigation" || capability.primary === "reasoning-plan";
  const unresolved = task.workflowRun?.planDecision?.status === "pending" ||
    (task.workflowRun?.planDecision?.status !== "approved" && (assessment?.uncertainty ||
      task.workflowRun?.reviewPolicy?.openDecision || task.workflowRun?.reviewPolicy?.uncertainty));
  const exceptional = assessment?.target === "frontier" && assessment.uncertainty && unresolved;
  const bounded = assessment?.scope === "bounded" && assessment.target === "light" &&
    (task.workflowRun?.planDecision?.status === "approved" || task.workflowRun?.reviewPolicy?.mode === "final_only");
  const repeatedRework = task.reviewRemediation?.authorStepId === stepId && (task.reviewRemediation.automaticReworks ?? 0) >= 2;
  const advanced = review || planning || repeatedRework || unresolved || assessment?.scope === "complex" || assessment?.target === "advanced";
  const target = exceptional ? "frontier" : advanced ? "advanced" :
    bounded || capability.primary === "intake" ? "light" : "standard";
  const effort = advanced || bounded ? "high" : capability.primary === "intake" ? "low" :
    assessment?.target === target ? assessment.effort : "medium";
  const active = bundle.pools.filter(p => p.enabled && (!selectedTool || p.toolId === selectedTool) &&
    request.installedToolIds?.has(p.toolId) && bundle.tools.some(t => t.id === p.toolId && t.enabled));
  const known = active.some(p => intelligenceOf(p));
  const history = known && active.some(p => p.cost === "metered" && p.rates) && bundle.routingPolicy?.allowMetered
    ? await routingHistory(root, workflow.id, stepId, assessment?.scope ?? "routine") : {};
  const maximum = exceptional ? "frontier" : assessment && classes.indexOf(assessment.maximum) >= classes.indexOf(target) &&
    assessment.maximum !== "frontier" ? assessment.maximum : "advanced";
  return Object.assign(request, {
    ...history, target, maximum, preferredPoolId, review,
    desiredEffort: explicit ?? (known ? effort : request.desiredEffort),
    strictEffort: Boolean(explicit && known),
    rationale: review ? "Independent review" : planning ? "Planning or investigation" :
      repeatedRework ? "Repeated review findings" : task.reviewState === "changes_requested" ? "Apply review findings" :
      unresolved ? "Unresolved decision" : assessment?.reason ?? "Step default",
    strengths: [capability.primary, ...(assessment?.strengths ?? [])],
    requiredFeatures: [...new Set([...(request.requiredFeatures ?? []), ...(assessment?.requiredFeatures ?? [])])]
  });
}
