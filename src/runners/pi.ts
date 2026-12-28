import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { RuntimeCapabilityProbe } from "./adapter.ts";

// Pi reads project sessionDir before applying --no-approve. Pin storage in both launch modes.
export function piEnvironment(env: Record<string, string>): Record<string, string> {
  const agentDir = env["PI_CODING_AGENT_DIR"] || process.env["PI_CODING_AGENT_DIR"] || join(homedir(), ".pi", "agent");
  const sessions = env["PI_CODING_AGENT_SESSION_DIR"] || process.env["PI_CODING_AGENT_SESSION_DIR"];
  return { ...env, PI_CODING_AGENT_SESSION_DIR: sessions || resolve(agentDir, "sessions", "mission-control") };
}

interface PiOptions {
  mode?: string;
  cwd?: string;
  sessionId?: string;
  effort?: string;
}

export function piArgs(modelArgs: string[], options: PiOptions, probe?: RuntimeCapabilityProbe): string[] {
  const args: string[] = [];
  if (probe) {
    args.push("--print", "--mode", "json", "--no-approve");
    if (options.mode !== "execute") {
      // Pi migrates this directory before processing --no-approve.
      if (options.cwd && existsSync(join(options.cwd, ".pi", "commands")) && !existsSync(join(options.cwd, ".pi", "prompts"))) {
        throw new Error("Pi would migrate .pi/commands. Migrate it first or choose another read-only tool.");
      }
      if (!probe["piTools"] || !probe["piNoExtensions"] || !probe["piNoMcp"] || !probe["piNoApprove"]) {
        throw new Error("Cannot verify read-only controls. Upgrade Pi or choose another tool.");
      }
      args.push("--no-extensions", "--no-mcp", "--tools", "read,grep,find,ls");
    }
  }
  if (modelArgs.length) {
    const [flag, id] = modelArgs;
    if (modelArgs.length !== 2 || flag !== "--model" || !id || !/^[\w@][\w.:@+-]*(?:\/[\w@][\w./:@+-]*)?$/.test(id)) {
      throw new Error("Pi expects --model followed by a model ID.");
    }
    // Pi can resolve a qualified ID against another provider unless --provider is explicit.
    const slash = id.indexOf("/");
    if (slash > 0) args.push("--provider", id.slice(0, slash));
    args.push("--model", id.slice(slash + 1));
  }
  if (options.effort) args.push("--thinking", options.effort);
  if (options.sessionId) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(options.sessionId)) throw new Error("Invalid Pi session ID.");
    args.push("--session-id", options.sessionId);
  }
  return args;
}
