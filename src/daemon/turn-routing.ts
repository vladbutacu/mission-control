import { resolveRunIdentityFromRouting } from "../core/agents/config/run-identity.ts";
import { loadAgentConfig } from "../core/agents/config/store.ts";
import { loadUsageSnapshots } from "../core/agents/config/usage-store.ts";
import { roleCapability } from "../core/agents/stage-routing.ts";
import { buildRoutingDecisionRecord, type RoutingDecisionRecord } from "../core/runs/routing-decision.ts";
import { quotaStateForPool, resolveStepRoutingContext, type StepRoutingContext } from "../core/runs/routing-inspect.ts";
import type { RunTurnInternal } from "./types.ts";

export async function routingDecisionForTurn(
  root: string,
  internal: RunTurnInternal
): Promise<RoutingDecisionRecord | undefined> {
  const task = internal.task;
  if (!task.workflowRun) return undefined;

  const identity = await resolveRunIdentityFromRouting(root, internal.agent, internal.modelPoolId);
  if (!identity) return undefined;

  const [bundle, usage] = await Promise.all([loadAgentConfig(root), loadUsageSnapshots(root)]);

  if (internal.routingContext) {
    const capability =
      internal.routingContext.explanation?.capability ?? roleCapability(internal.step.agent);
    return buildRoutingDecisionRecord({
      harness: internal.agent,
      modelPoolId: internal.modelPoolId,
      capability,
      source: internal.routingContext.routing.source,
      reason: internal.routingContext.routing.routeReason ?? internal.routingContext.routing.source,
      identity,
      ...(internal.routingContext.routing.effectiveEffort
        ? { effectiveEffort: internal.routingContext.routing.effectiveEffort }
        : {}),
      quotaState: quotaStateForPool(bundle, usage, internal.agent, internal.modelPoolId),
      explanation: internal.routingContext.explanation
    });
  }

  const context: StepRoutingContext | null = await resolveStepRoutingContext(
    root,
    task.workflowRun.workflowId,
    internal.step.id,
    task.stageAgentOverrides,
    task.stageModelPoolOverrides,
    internal.workspace.cwd,
    undefined,
    task.stageReasoningExceptions,
    task,
    { installedToolIds: new Set([internal.resolvedRunner.agent]) }
  );
  if (!context) return undefined;

  const capability =
    context.explanation?.capability ?? roleCapability(internal.step.agent);

  return buildRoutingDecisionRecord({
    harness: internal.agent,
    modelPoolId: internal.modelPoolId,
    capability,
    source: context.routing.source,
    reason: context.routing.routeReason ?? context.routing.source,
    identity,
    ...(context.routing.effectiveEffort ? { effectiveEffort: context.routing.effectiveEffort } : {}),
    quotaState: quotaStateForPool(bundle, usage, internal.agent, internal.modelPoolId),
    explanation: context.explanation
  });
}
