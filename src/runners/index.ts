import type { RouteRequest } from "../core/agents/config/optimizer.ts";
import type { ToolId, ModelPoolId } from "../core/types.ts";
import type { WorkflowStep } from "../core/workflows/index.ts";
import { resolveLaunchByIds } from "../core/agents/config/launch.ts";
import { HeadlessAgentRunner, type RunnerLaunchContext } from "./headless.ts";
import { AcpAgentRunner } from "./acp/runner.ts";
import { InteractiveAgentRunner } from "./interactive.ts";
import { shouldUseInteractiveRunner } from "./interactive-mode.ts";
import type { AgentRunner } from "./types.ts";

export interface CreateRunnerOptions {
  /**
   * Force interactive (true) or headless (false). When omitted, `stepContext`
   * is used to decide dual-mode routing.
   */
  interactive?: boolean;
  /** Workflow step context for dual-mode interactive vs headless selection. */
  stepContext?: {
    stepKind: WorkflowStep["kind"];
    mode?: "plan" | "execute";
    reviewer?: boolean;
    checksRemediation?: boolean;
  };
}

function resolveInteractive(
  launch: RunnerLaunchContext,
  options: CreateRunnerOptions
): boolean {
  if (options.interactive === true) return launch.tool.adapter !== "acp";
  if (options.interactive === false) return false;
  if (!options.stepContext) return false;
  return shouldUseInteractiveRunner({
    stepKind: options.stepContext.stepKind,
    adapter: launch.tool.adapter,
    reviewer: Boolean(options.stepContext.reviewer),
    checksRemediation: Boolean(options.stepContext.checksRemediation)
  });
}

/** Build the concrete runner for a resolved launch (ACP agents use JSON-RPC). */
function realRunner(
  agent: ToolId,
  launch: RunnerLaunchContext,
  options: CreateRunnerOptions = {},
  reviewRoute = false
): AgentRunner {
  const reviewer = reviewRoute || options.stepContext?.reviewer || options.stepContext?.stepKind === "review";
  if (launch.tool.adapter === "acp") {
    return new AcpAgentRunner(agent, launch, reviewer);
  }
  const piReadOnly = launch.tool.adapter === "pi" && (reviewer || options.stepContext?.mode === "plan" || options.stepContext?.stepKind === "conversation");
  if (!piReadOnly && resolveInteractive(launch, options)) {
    return new InteractiveAgentRunner(agent, launch, reviewer);
  }
  return new HeadlessAgentRunner(agent, launch, reviewer);
}

export function createAgentRunner(
  agent: ToolId,
  launch?: RunnerLaunchContext,
  options: CreateRunnerOptions = {}
): AgentRunner {
  if (!launch) {
    throw new Error(`A launch context (tool + model pool) is required to run "${agent}".`);
  }
  return realRunner(agent, launch, options);
}

/**
 * Create a runner for an already-resolved routing decision. Uses the exact pool
 * the router chose (the no-arg default, or an operator pin) instead of
 * re-selecting via the optimizer — the two must not diverge.
 */
export async function createRunnerForRouting(
  root: string,
  routing: { toolId: ToolId; modelPoolId: ModelPoolId; request?: RouteRequest },
  options: CreateRunnerOptions = {}
): Promise<AgentRunner> {
  const launch = await resolveLaunchByIds(root, routing.toolId, routing.modelPoolId, routing.request ?? { role: options.stepContext?.reviewer ? "reviewer" : "author" });
  if (!launch) {
    throw new Error(`No eligible model pool "${routing.modelPoolId}" for tool "${routing.toolId}".`);
  }
  if (routing.request?.role === "reviewer" || routing.request?.review) {
    return realRunner(routing.toolId, launch, options, true);
  }
  return realRunner(routing.toolId, launch, options);
}
