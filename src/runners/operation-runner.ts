import { resolveOperationLaunch } from "../core/agents/config/operation-launch.ts";
import type { AiPreference } from "../core/agents/config/preferences.ts";
import type { EffortLevel } from "../core/types.ts";
import { createAgentRunner } from "./index.ts";
import type { AgentRunner } from "./types.ts";

export async function createOperationRunner(
  root: string,
  operation: string,
  options?: { runner?: AgentRunner; toolId?: string; legacy?: AiPreference; cwd?: string }
): Promise<{ runner: AgentRunner; modelPoolId?: string; effort?: EffortLevel }> {
  if (options?.runner) return { runner: options.runner };
  const launch = await resolveOperationLaunch(root, operation, {
    ...(options?.toolId ? { launch: { toolId: options.toolId } } : {}),
    ...(options?.legacy ? { legacy: options.legacy } : {}),
    ...(options?.cwd ? { cwd: options.cwd } : {})
  });
  return {
    runner: createAgentRunner(launch.tool.id, launch),
    modelPoolId: launch.pool.id,
    ...(launch.effort ? { effort: launch.effort } : {})
  };
}
