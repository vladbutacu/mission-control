import type { McpLaunch } from "../../src/mcp/launcher.ts";

export const retiredName = "gbrain";

export function retiredLaunch(launch: McpLaunch): McpLaunch {
  const args = [...launch.args];
  args[args.length - 1] = args.at(-1)!.replace("mission-control-server.", "gbrain-server.");
  return { command: launch.command, args };
}
