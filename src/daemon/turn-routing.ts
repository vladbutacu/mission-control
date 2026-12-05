import {
  formatStepNoRouteMessage,
  resolveAgentForStep,
  resolveStepRouting,
  type ResolvedRouting
} from "../core/agents/stage-agents.ts";
import { observeProviderCondition } from "../core/agents/provider-conditions.ts";
import { markTaskBlocked } from "../core/tasks/tasks.ts";
import type { HarnessTask, ToolId } from "../core/types.ts";
import type { AgentRunner } from "../runners/types.ts";
import { resolveRunIdentityFromRouting } from "../core/agents/config/run-identity.ts";
import { loadAgentConfig } from "../core/agents/config/store.ts";
import { loadUsageSnapshots } from "../core/agents/config/usage-store.ts";
import { roleCapability } from "../core/agents/stage-routing.ts";
import { buildRoutingDecisionRecord, type RoutingDecisionRecord } from "../core/runs/routing-decision.ts";
import { inspectStepRoutingDecision, quotaStateForPool, resolveStepRoutingContext, type StepRoutingContext } from "../core/runs/routing-inspect.ts";
import { now, type TurnSummary, type RunTurnInternal } from "./types.ts";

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

export class AgentCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentCapacityError";
  }
}

export async function requireStepAgent(
  root: string,
  task: HarnessTask,
  stepId: string,
  runner?: AgentRunner,
  installedToolIds?: Set<ToolId>
): Promise<ResolvedRouting> {
  if (!task.workflowRun) {
    throw new Error(`Task ${task.id} has no workflow run.`);
  }
  const runtimeEligibility = installedToolIds
    ? { installedToolIds }
    : runner ? { installedToolIds: new Set([runner.agent]) } : undefined;
  const routing = await resolveStepRouting(
    root,
    task.workflowRun.workflowId,
    stepId,
    task.stageAgentOverrides,
    task.stageModelPoolOverrides,
    undefined,
    task.agentSessionId && task.agentSessionAgent && task.agentSessionModelPool
      ? { agent: task.agentSessionAgent, modelPoolId: task.agentSessionModelPool }
      : undefined,
    task.stageReasoningExceptions,
    task,
    runtimeEligibility
  );
  if (!routing) {
    const preferred = await resolveAgentForStep(
      root,
      task.workflowRun.workflowId,
      stepId,
      task.stageAgentOverrides
    );
    if (!preferred) {
      throw new Error(`No agent configured for workflow step "${stepId}".`);
    }
    try {
      const view = await inspectStepRoutingDecision(root, task, stepId, runtimeEligibility);
      if (view?.blocked) {
        const evidenceAt = now();
        await observeProviderCondition(root, {
          scope: { kind: "stage", toolId: preferred, taskId: task.id, stageId: stepId },
          reason: "stage-blocked",
          evidenceAt,
          severity: "critical",
          summary: view.blocked.reason,
          affectedStages: [stepId],
          suggestedAction: {
            kind: task.stageModelPoolOverrides?.[stepId] ? "clear-pin" : "inspect-alternatives",
            label: task.stageModelPoolOverrides?.[stepId] ? "Review model pin" : "Inspect alternatives"
          },
          taskTitle: task.title,
          alternatives: view.blocked.alternatives
        });
      }
    } catch (error) {
      console.warn("blocked route warning could not be recorded", error instanceof Error ? error.message : String(error));
    }
    throw new AgentCapacityError(
      await formatStepNoRouteMessage(
        root,
        task.workflowRun.workflowId,
        stepId,
        task.stageAgentOverrides,
        task.stageModelPoolOverrides,
        task,
        runtimeEligibility
      )
    );
  }
  return routing;
}

export async function resolveTurnAgent(
  root: string,
  task: HarnessTask,
  stepId: string,
  runner?: AgentRunner,
  installedToolIds?: Set<ToolId>
): Promise<ResolvedRouting | TurnSummary> {
  try {
    return await requireStepAgent(root, task, stepId, runner, installedToolIds);
  } catch (error) {
    if (error instanceof AgentCapacityError) {
      await markTaskBlocked(root, task.id, error.message);
      return { runId: task.runId ?? task.id, execution: "blocked" };
    }
    throw error;
  }
}
