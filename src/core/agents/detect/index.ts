import { lstat, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AgentToolConfig, ModelPoolConfig } from "../config/types.ts";
import { resolveRuntimeCommand } from "../runtime/launch.ts";
import { claudeFiles, readClaude } from "./claude.ts";
import { codexFiles, readCodex } from "./codex.ts";
import { readCursor, readKiro } from "./kiro-cursor.ts";
import { opencodeFiles, readOpencode } from "./opencode.ts";
import { displayPath, mtimeOf, runList, safeError, withTimeout } from "./safe.ts";
import { supersededPoolIds } from "./superseded.ts";
import type { DetectContext, DetectedTool, ReaderResult } from "./types.ts";

export type { DetectedTool } from "./types.ts";

export const DETECT_CACHE_MS = 5 * 60_000;

type Reader = (ctx: DetectContext) => Promise<ReaderResult>;

/** Tools with a reader. `files` are the fixed config paths whose mtimes bust the cache. */
const READERS: Record<string, { read: Reader; files: (ctx: { home: string }) => string[] }> = {
  claude: { read: readClaude, files: claudeFiles },
  opencode: { read: readOpencode, files: opencodeFiles },
  codex: { read: readCodex, files: codexFiles },
  kiro: { read: readKiro, files: () => [] },
  cursor: { read: readCursor, files: () => [] }
};

export interface DetectDeps {
  home: string;
  env: NodeJS.ProcessEnv;
  now: () => number;
  run: DetectContext["run"];
  fetchCodexModels: DetectContext["fetchCodexModels"];
  /** Resolved binary path, or null when not on PATH. */
  resolveCommand: (tool: AgentToolConfig) => string | null;
  /** A command name that exists as a symlink whose target is gone. */
  findBrokenLink: (tool: AgentToolConfig) => Promise<string | undefined>;
}

/** Search PATH plus the usual user bin dirs for a dangling symlink named like the command. */
export async function findBrokenSymlink(names: string[], home: string, envPath = process.env["PATH"] ?? ""): Promise<string | undefined> {
  const dirs = [...envPath.split(path.delimiter).filter(Boolean), path.join(home, ".local", "bin")];
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        if (!(await lstat(file)).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      if (await stat(file).then(() => false, () => true)) return file;
    }
  }
  return undefined;
}

export function defaultDetectDeps(
  root: string,
  fetchCodexModels: DetectDeps["fetchCodexModels"]
): DetectDeps {
  // HARNESS_DETECT_HOME keeps the operator's real home out of tests.
  const home = process.env["HARNESS_DETECT_HOME"] ?? os.homedir();
  return {
    home,
    env: process.env,
    now: Date.now,
    run: (command, args) => runList(command, args),
    fetchCodexModels,
    resolveCommand: (tool) => resolveRuntimeCommand(tool, root).command,
    findBrokenLink: (tool) => findBrokenSymlink([tool.command, ...(tool.fallbackCommands ?? [])], home)
  };
}

interface CacheEntry {
  signature: string;
  at: number;
  value: DetectedTool;
}

export interface Detector {
  detect(tools: AgentToolConfig[], pools: ModelPoolConfig[], opts?: { refresh?: boolean }): Promise<DetectedTool[]>;
}

const NO_PROVIDER = { id: "unknown", label: "Unknown", isOverride: false };

export function createDetector(deps: DetectDeps): Detector {
  const cache = new Map<string, CacheEntry>();

  async function scan(tool: AgentToolConfig, signature: string): Promise<DetectedTool> {
    const scannedAt = new Date(deps.now()).toISOString();
    const base = { toolId: tool.id, scannedAt, sources: [], models: [], supersededPoolIds: [] };
    const reader = READERS[tool.id];
    const command = deps.resolveCommand(tool);

    if (!command) {
      const broken = await deps.findBrokenLink(tool);
      if (broken) {
        return {
          ...base, status: "broken-install", provider: NO_PROVIDER,
          error: `Install looks broken: command found at ${displayPath(broken, deps.home)} but target is missing`
        };
      }
      return { ...base, status: "not-installed", provider: NO_PROVIDER, error: `${tool.command} was not found on PATH` };
    }
    const cmd = command ? { command: { path: command } } : {};
    if (!reader) return { ...base, ...cmd, status: "no-detector", provider: NO_PROVIDER };

    const ctx: DetectContext = {
      home: deps.home, env: deps.env, command: command ?? tool.command,
      run: deps.run, fetchCodexModels: deps.fetchCodexModels
    };
    try {
      const result = await withTimeout(reader.read(ctx));
      return { ...base, ...cmd, ...result };
    } catch (err) {
      const prior = cache.get(tool.id);
      const error = safeError(err, deps.home);
      // Keep the last good result so the UI can say "as of <time>".
      if (prior && prior.signature === signature && prior.value.models.length > 0) {
        return { ...prior.value, error };
      }
      return { ...base, ...cmd, status: "read-error", provider: NO_PROVIDER, error };
    }
  }

  async function one(tool: AgentToolConfig, refresh: boolean): Promise<DetectedTool> {
    const reader = READERS[tool.id];
    const files = reader ? reader.files({ home: deps.home }) : [];
    const signature = (await Promise.all(files.map(mtimeOf))).join(",");
    const hit = cache.get(tool.id);
    if (!refresh && hit && hit.signature === signature && deps.now() - hit.at < DETECT_CACHE_MS) {
      return hit.value;
    }
    const value = await scan(tool, signature);
    cache.set(tool.id, { signature, at: deps.now(), value });
    return value;
  }

  return {
    // Superseded pools depend on saved pools, so they are computed after the cache.
    detect: async (tools, pools, opts = {}) =>
      (await Promise.all(tools.map((tool) => one(tool, opts.refresh === true)))).map((value) => ({
        ...value,
        supersededPoolIds: supersededPoolIds(value, pools)
      }))
  };
}

let routingDetector: Detector | undefined;

/**
 * Pools to skip when routing because their tool runs on an overridden provider.
 * shortcut: Claude only (file and env reads, no CLI spawn); extend to Codex when its
 * config override needs the same treatment.
 */
export async function supersededPoolsForRouting(
  root: string,
  tools: AgentToolConfig[],
  pools: ModelPoolConfig[]
): Promise<Set<string>> {
  const claude = tools.filter((tool) => tool.id === "claude" && tool.enabled);
  if (claude.length === 0) return new Set();
  routingDetector ??= createDetector(defaultDetectDeps(root, async () => null));
  const detected = await routingDetector.detect(claude, pools);
  return new Set(detected.flatMap((entry) => entry.supersededPoolIds));
}
