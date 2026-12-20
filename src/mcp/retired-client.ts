import path from "node:path";
import type { McpLaunch } from "./launcher-types.ts";

// Historical signatures for ownership checks only. Never invoke this entry.
export const retiredClientName = "gbrain";
const formerServer = `${retiredClientName}-server`;

export function retiredClientSignature(launch: McpLaunch): McpLaunch {
  const args = [...launch.args];
  args[args.length - 1] = args.at(-1)!.replace(/mission-control-server\.(ts|js)$/, `${formerServer}.$1`);
  return { command: launch.command, args };
}

export function isMovedRetiredClient(entry: Record<string, unknown>, root: string): boolean {
  const env = entry["env"];
  const args = entry["args"];
  return entry["name"] === retiredClientName &&
    !!env && typeof env === "object" && "HARNESS_ROOT" in env && env.HARNESS_ROOT === root &&
    Array.isArray(args) && args.some(arg => typeof arg === "string" && [`${formerServer}.js`, `${formerServer}.ts`].includes(path.basename(arg)));
}
