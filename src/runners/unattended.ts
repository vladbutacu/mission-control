import type { AgentToolConfig } from "../core/agents/config/types.ts";

export const reviewAgent = "mc-review";

export function unattendedTool(tool: AgentToolConfig): AgentToolConfig {
  if (!tool.builtin || tool.adapter !== "opencode" || tool.readOnlyCommandTemplate?.length) return tool;
  return { ...tool, readOnlyCommandTemplate: ["run", "--standalone", "--agent", reviewAgent, "--format", "json", "{model}"] };
}
