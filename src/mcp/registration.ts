import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ensureDir, withFileLock, writeJsonFile } from "../core/infra/fs.ts";
import type { McpLaunch } from "./launcher-types.ts";
import { retiredClientName, retiredClientSignature } from "./retired-client.ts";

export const serverName = "mission-control";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseConfig(text: string): unknown {
  // JSON.parse silently drops duplicate keys, which can hide a conflicting registration.
  let fields = 0;
  const parsed: unknown = JSON.parse(text, (_key, value: unknown) => {
    if (record(value)) fields += Object.keys(value).length;
    return value;
  });
  const tokens = text.match(/"(?:[^"\\]|\\.)*"\s*:?/g) ?? [];
  if (tokens.filter((token) => token.endsWith(":")).length !== fields) {
    throw Error("Ambiguous MCP configuration. Check for duplicate keys.");
  }
  return parsed;
}

export function grokRegistry(text: string): Map<string, Record<string, unknown>> {
  const registry = new Map<string, Record<string, unknown>>();
  const parsed = parseConfig(text);
  const invalid = "Cannot verify the Grok MCP registry.";
  function add(name: unknown, entry: unknown) {
    if (typeof name !== "string" || !name || name.trim() !== name || registry.has(name) || !record(entry)) {
      throw Error(invalid);
    }
    const args = entry["args"];
    const target = entry["command"] ?? entry["url"];
    if (
      ("name" in entry && entry["name"] !== name) ||
      typeof target !== "string" || !target.trim() ||
      (args !== undefined && (!Array.isArray(args) || args.some(arg => typeof arg !== "string")))
    ) {
      throw Error(invalid);
    }
    registry.set(name, { ...entry, name });
  }
  if (record(parsed) && !("servers" in parsed)) {
    for (const [name, entry] of Object.entries(parsed)) add(name, entry);
  } else {
    const list = record(parsed) && Object.keys(parsed).length === 1 ? parsed["servers"] : parsed;
    if (!Array.isArray(list)) throw Error(invalid);
    for (const entry of list) add(entry?.name, entry);
  }
  return registry;
}

async function existingConfig(file: string): Promise<Record<string, unknown> | undefined> {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Refusing to edit a linked or nonregular MCP configuration file.");
  const config = parseConfig(new TextDecoder("utf8", { fatal: true }).decode(await readFile(file)));
  if (!record(config)) throw Error("Invalid MCP configuration.");
  return config;
}

export async function registerRunClient(
  root: string,
  file: string,
  adapter: "claude" | "opencode",
  launch: McpLaunch,
  env: Record<string, string>
) {
  const key = adapter === "claude" ? "mcpServers" : "mcp";
  function entry({ command, args }: McpLaunch) {
    return adapter === "claude"
      ? { command, args, env }
      : { type: "local", command: [command, ...args], environment: env, enabled: true };
  }
  await ensureDir(root, path.dirname(file));
  return withFileLock(root, file, async () => {
    const existing = await existingConfig(file);
    const config = existing ?? { [key]: {} };
    const servers = config[key];
    if (!record(servers)) throw Error("Invalid MCP server list.");
    const current = entry(launch);
    const retired = entry(retiredClientSignature(launch));
    for (const [name, value] of Object.entries(servers)) {
      if (name === serverName || name === retiredClientName) continue;
      if (!record(value) || isDeepStrictEqual(value, retired) || isDeepStrictEqual(value, current)) {
        throw Error("Ambiguous MCP server list. Review the existing configuration.");
      }
    }
    if (!(retiredClientName in servers) && isDeepStrictEqual(servers[serverName], current)) return config;
    if (existing && (serverName in servers || !isDeepStrictEqual(servers[retiredClientName], retired))) {
      throw Error("MCP registration conflicts with this run. Review the existing configuration.");
    }
    delete servers[retiredClientName];
    servers[serverName] = current;
    await writeJsonFile(root, file, config);
    return config;
  });
}
