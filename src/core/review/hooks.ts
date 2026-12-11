import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { redactSecrets } from "../inventory/redact.ts";

export type HookEvent =
  | "on_turn_start"
  | "on_turn_complete"
  | "on_push"
  | "on_blocked"
  | "on_file_change";

export interface HarnessHook {
  event: HookEvent;
  pattern?: string;
  command: string;
  timeout?: number;
  required?: true;
}

export interface HookBlock {
  command: string;
  reason: string;
}

export interface HookContext {
  task: { id: string; title: string; description: string; agent: string };
  runId: string;
  prompt?: string;
  reply?: string;
  exitCode?: number;
  blockedReason?: string;
  branch?: string;
  commitCount?: number;
  diff?: string;
  changedFiles?: string[];
  workspace: { cwd: string; isRepo: boolean };
}

const DEFAULT_TIMEOUT_S = 60;
const HOOKS_FILE = ".harness/hooks.yml";

/** Parse `.harness/hooks.yml` via the shared YAML dependency. */
function parseHooksFile(text: string, strict: boolean): HarnessHook[] {
  const raw = parseYaml(text);
  const entries = raw?.hooks;
  if (!Array.isArray(entries)) {
    if (strict) throw new Error("Expected a hooks list.");
    return [];
  }

  const hooks: HarnessHook[] = [];
  for (const item of entries) {
    const entry = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
    const event = typeof entry["event"] === "string" ? entry["event"].trim() : "";
    const command = typeof entry["command"] === "string" ? entry["command"].trim() : "";
    if (!isHookEvent(event) || !command) {
      if (strict) throw new Error("Expected a hook event and command.");
      continue;
    }
    if (strict && entry["required"] !== undefined &&
        (event !== "on_turn_start" || typeof entry["required"] !== "boolean")) {
      throw new Error("Only on_turn_start supports a boolean required field.");
    }

    const hook: HarnessHook = { event, command };
    if (event === "on_turn_start" && entry["required"] === true) hook.required = true;
    if (typeof entry["pattern"] === "string" && entry["pattern"].trim()) {
      hook.pattern = entry["pattern"].trim();
    }
    if (typeof entry["timeout"] === "number" && Number.isFinite(entry["timeout"]) && entry["timeout"] > 0) {
      hook.timeout = Math.floor(entry["timeout"]);
    }
    hooks.push(hook);
  }

  return hooks;
}

const VALID_EVENTS: HookEvent[] = [
  "on_turn_start",
  "on_turn_complete",
  "on_push",
  "on_blocked",
  "on_file_change"
];

function isHookEvent(value: string): value is HookEvent {
  return (VALID_EVENTS as string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

async function loadHooksFrom(workspacePath: string, strict = false): Promise<HarnessHook[]> {
  const candidate = path.join(workspacePath, HOOKS_FILE);
  try {
    const text = await readFile(candidate, "utf8");
    return parseHooksFile(text, strict);
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

interface HookRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runSingleHook(
  hook: HarnessHook,
  contextJson: string,
  cwd: string
): Promise<HookRunResult> {
  const timeoutMs = (hook.timeout ?? DEFAULT_TIMEOUT_S) * 1000;

  return new Promise((resolve) => {
    const child = spawn(hook.command, [], {
      cwd,
      shell: true,
      detached: true, // own process group so timeout can kill the whole tree
      env: { ...process.env, PROJECT_DIR: cwd },
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });

    const timer = setTimeout(() => {
      timedOut = true;
      // Kill the whole process group (shell + descendants). Killing only the
      // shell leaves orphaned grandchildren holding the stdio pipes open, so the
      // 'close' event never fires and the timeout does not actually bound the run
      // (seen on Linux where sh forks rather than execs the command).
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout, stderr: err.message, timedOut: false });
    });

    // Pipe context JSON via stdin and close. Hooks that exit without reading stdin
    // can close the pipe early; ignore EPIPE so Vitest does not see an unhandled error.
    const stdin = child.stdin;
    if (stdin) {
      stdin.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code !== "EPIPE") {
          clearTimeout(timer);
          resolve({ exitCode: 1, stdout, stderr: err.message, timedOut: false });
        }
      });
      stdin.write(contextJson);
      stdin.end();
    }
  });
}

/**
 * Run all hooks matching `event` from the workspace's `.harness/hooks.yml`.
 * Hooks execute sequentially. Exit code 2 blocks the chain, as does any
 * failure of a required start hook.
 */
export async function runHooks(
  workspacePath: string,
  event: HookEvent,
  context: HookContext,
  onOutput?: (chunk: string) => void
): Promise<HookBlock | undefined> {
  let allHooks: HarnessHook[];
  try {
    allHooks = await loadHooksFrom(workspacePath, event === "on_turn_start");
  } catch {
    return { command: HOOKS_FILE, reason: `Could not read or parse ${HOOKS_FILE}.` };
  }
  const matching = allHooks.filter((h) => h.event === event);
  if (!matching.length) return undefined;

  // Filter by pattern for on_file_change.
  const hooksToRun =
    event === "on_file_change" && context.changedFiles?.length
      ? matching.filter((h) => {
          if (!h.pattern) return true;
          const re = globToRegex(h.pattern);
          return context.changedFiles!.some((f) => re.test(f));
        })
      : matching;

  const contextJson = JSON.stringify(context);

  for (const hook of hooksToRun) {
    onOutput?.(`\n[hook] ${hook.event}: ${hook.command}\n`);
    const result = await runSingleHook(hook, contextJson, workspacePath);

    if (result.timedOut) {
      if (hook.required) {
        return { command: hook.command, reason: `Setup hook timed out after ${hook.timeout ?? DEFAULT_TIMEOUT_S}s.` };
      }
      onOutput?.(`[hook] timed out after ${hook.timeout ?? DEFAULT_TIMEOUT_S}s\n`);
      continue;
    }

    if (result.exitCode === 2 || (hook.required && result.exitCode !== 0)) {
      const detail = redactSecrets(result.stderr.trim());
      const fallback = hook.required ? `Setup hook failed (exit ${result.exitCode}).` : "Blocked by hook.";
      return { command: hook.command, reason: detail || fallback };
    }

    if (result.exitCode !== 0) {
      onOutput?.(`[hook] non-blocking error (exit ${result.exitCode}): ${result.stderr.trim()}\n`);
    }
  }

  return undefined;
}

/**
 * Load and return all hooks for a workspace (for the API/MCP read endpoint).
 */
export async function listHooks(workspacePath: string): Promise<HarnessHook[]> {
  return loadHooksFrom(workspacePath);
}

// ---------------------------------------------------------------------------
// Glob → RegExp (minimal, enough for *.py, src/**/*.ts, etc.)
// ---------------------------------------------------------------------------

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}
