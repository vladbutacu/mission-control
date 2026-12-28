import { reviewAgent } from "../runners/unattended.ts";
import { readTools } from "./read-tools.ts";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

import { resolveCommandBinary } from "../core/agents/resolver.ts";
import { grokRegistry, registerRunClient, serverName } from "./registration.ts";
import { isMovedRetiredClient, retiredClientSignature } from "./retired-client.ts";
import type { AgentToolConfig } from "../core/agents/config/types.ts";
import type { McpLaunch, McpConfigArgs } from "./launcher-types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "../..");
const exec = promisify(execFile);

export function resolveMissionControlLauncher(): McpLaunch {
  const distServer = path.resolve(here, "mission-control-server.js");
  if (path.basename(here) === "dist") {
    if (!existsSync(distServer)) throw Error("The packaged Mission Control MCP server is missing.");
    return { command: process.execPath, args: [distServer] };
  }
  const tsServer = path.resolve(here, "mission-control-server.ts");
  const tsxBin = path.join(packageRoot, "node_modules", ".bin", "tsx");
  if (existsSync(tsxBin)) {
    return { command: tsxBin, args: [tsServer] };
  }
  return { command: process.execPath, args: ["--import", "tsx", tsServer] };
}

export function grokMcpEntryMatchesHarness(entry: unknown, harnessRoot: string): boolean {
  const expected = { name: serverName, ...resolveMissionControlLauncher(), env: { HARNESS_ROOT: harnessRoot } };
  return isDeepStrictEqual(entry, expected) ||
    isDeepStrictEqual(entry, { ...expected, scope: "user", enabled: true });
}

export function grokMcpArgFlags(args: string[]): string[] {
  return args.flatMap((arg) => (arg.startsWith("-") ? [`--args=${arg}`] : ["--args", arg]));
}

export async function ensureGrokMcp(harnessRoot: string, command: string): Promise<void> {
  const launch = resolveMissionControlLauncher();
  const agentCommand = resolveCommandBinary(command, harnessRoot);
  const { stdout } = await exec(agentCommand, ["mcp", "list", "--json"], {
    cwd: harnessRoot,
    timeout: 10_000,
    maxBuffer: 1024 * 1024
  });
  const registry = grokRegistry(stdout);
  const retiredPath = retiredClientSignature(launch).args.at(-1);
  for (const [name, entry] of registry) {
    const args = entry["args"];
    if (!Array.isArray(args)) continue;
    if (args.includes(retiredPath) || isMovedRetiredClient(entry, harnessRoot)) {
      throw Error("Inspect the retired Grok MCP registration and remove it manually if it belongs to Mission Control.");
    }
    if (name !== serverName && args.includes(launch.args.at(-1))) {
      throw Error("Mission Control is already registered in Grok under another name.");
    }
  }
  const current = registry.get(serverName);
  if (current) {
    if (grokMcpEntryMatchesHarness(current, harnessRoot)) return;
    throw Error("The existing Mission Control registration in Grok does not match this installation.");
  }

  const addArgs = [
    "mcp",
    "add",
    serverName,
    "--command",
    launch.command,
    ...grokMcpArgFlags(launch.args),
    "--env",
    `HARNESS_ROOT=${harnessRoot}`
  ];
  await exec(agentCommand, addArgs, { cwd: harnessRoot, timeout: 15_000, maxBuffer: 1024 * 1024 });
}

export function missionControlEnvironment(opts: {
  harnessRoot: string; runId: string; projectId?: string; unattended?: boolean;
}) {
  const envOverrides: Record<string, string> = {
    HARNESS_ROOT: opts.harnessRoot,
    HARNESS_RUN_ID: opts.runId
  };
  if (opts.unattended) envOverrides["HARNESS_UNATTENDED"] = "1";
  if (opts.projectId) {
    envOverrides["HARNESS_PROJECT_ID"] = opts.projectId;
  }
  return envOverrides;
}

export async function writeMissionControlMcpConfig(opts: {
  tool: AgentToolConfig;
  harnessRoot: string;
  runId: string;
  runDir: string;
  projectId?: string;
  unattended?: boolean;
}): Promise<McpConfigArgs> {
  if (opts.tool.adapter === "pi") return { cliArgs: [], env: {} };
  const launch = resolveMissionControlLauncher();
  const { command, args } = launch;
  const envOverrides = missionControlEnvironment(opts);

  if (opts.tool.adapter === "grok") {
    await ensureGrokMcp(opts.harnessRoot, opts.tool.command);
    return { cliArgs: [], env: envOverrides };
  }

  const adapter = opts.tool.adapter;
  if (adapter === "claude" || adapter === "opencode") {
    const file = adapter === "claude" ? "mcp-config.json" : "opencode-mcp.json";
    const configPath = path.join(opts.runDir, file);
    const config = await registerRunClient(opts.harnessRoot, configPath, adapter, launch, envOverrides);
    const cliArgs = adapter === "claude" ? ["--mcp-config", configPath] : [];
    if (opts.unattended && adapter === "claude") {
      cliArgs.push("--allowedTools", readTools.map(name => "mcp__mission-control__" + name).join(","));
    }
    if (opts.unattended && adapter === "opencode") {
      const reads = Object.fromEntries(readTools.map(name => ["mission-control_" + name, "allow"]));
      if (opts.tool.readOnlyCommandTemplate?.includes(reviewAgent)) {
        config["agent"] = {
          [reviewAgent]: { mode: "primary", description: "Review project evidence", permission: { "*": "deny", ...reads } }
        };
      } else {
        config["permission"] = reads;
      }
    }
    return {
      cliArgs,
      env: adapter === "claude" ? envOverrides : { ...envOverrides, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
      configPath
    };
  }

  const mcpArgs = [...args, opts.harnessRoot, opts.runId, ...(opts.projectId ? [opts.projectId] : [])];
  const cliArgs = [
    "-c",
    `mcp_servers.mission-control.command=${JSON.stringify(command)}`,
    "-c",
    `mcp_servers.mission-control.args=[${mcpArgs.map((a) => JSON.stringify(a)).join(", ")}]`
  ];
  if (opts.unattended && adapter === "codex") {
    for (const name of readTools) cliArgs.push("-c", `mcp_servers.mission-control.tools.${name}.approval_mode="approve"`);
  }
  if (opts.tool.adapter === "codex" && (opts.projectId || opts.unattended)) {
    const variables = opts.unattended ? ["HARNESS_PROJECT_SESSION", "HARNESS_UNATTENDED"] : ["HARNESS_PROJECT_SESSION"];
    cliArgs.push("-c", "mcp_servers.mission-control.env_vars=" + JSON.stringify(variables));
  }
  return { cliArgs, env: envOverrides };
}
