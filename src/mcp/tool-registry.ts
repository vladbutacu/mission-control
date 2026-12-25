import { listRuns } from "../core/tasks/runs.ts";
import { isReadTool } from "./read-tools.ts";
import { hookTools } from "./tools/hooks.ts";
import { kernelTools } from "./tools/kernel.ts";
import { memoryTools } from "./tools/memory.ts";
import { proposalTools } from "./tools/proposals.ts";
import { skillTools } from "./tools/skills.ts";
import { taskTools } from "./tools/tasks.ts";
import { projectJobTools } from "./tools/project-jobs.ts";
import type { McpToolContext, McpToolDefinition, McpToolHandler } from "./types.ts";

const MODULES = [memoryTools, proposalTools, taskTools, kernelTools, skillTools, hookTools, projectJobTools];

export const TOOL_DEFS: McpToolDefinition[] = MODULES.flatMap(module => module.definitions)
  .map(tool => ({ ...tool, annotations: { readOnlyHint: isReadTool(tool.name) } }));

const HANDLERS = new Map<string, McpToolHandler>(
  MODULES.flatMap((module) => Object.entries(module.handlers))
);

export async function callTool(
  ctx: McpToolContext,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const handler = HANDLERS.get(name);
  if (!handler) throw new Error(`Unknown tool: ${name}`);
  if (ctx.projectId !== undefined && ("projectId" in args && args["projectId"] !== ctx.projectId || !ctx.projectId)) {
    throw Error("Tool request is outside the current project.");
  }
  if (ctx.unattended) {
    if (!isReadTool(name)) throw Error("Unattended MCP access is read-only.");
    const active = (await listRuns(ctx.root, ctx.projectId)).some(run =>
      run.id === ctx.runId && run.status === "running" && run.projectId === ctx.projectId && !run.completedAt);
    if (!active) throw Error("No active run in this scope.");
  }
  return handler(ctx, args);
}