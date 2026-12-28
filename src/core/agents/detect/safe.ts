import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { redactSecrets } from "../../inventory/redact.ts";
import { buildLaunchEnv } from "../runtime/launch.ts";
import type { DetectedProvider } from "./types.ts";

const execFileAsync = promisify(execFile);

export const LIST_TIMEOUT_MS = 5_000;

/** Names whose values must never leave the machine. */
export const SECRET_NAME = /KEY|TOKEN|SECRET|AUTH|HEADER/i;

/** Run a list command: argv array, no shell, 5 s timeout. */
export async function runList(command: string, args: string[], timeoutMs = LIST_TIMEOUT_MS, cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync(command, args, {
    cwd,
    env: buildLaunchEnv(command),
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024
  });
  return String(stdout);
}

/** Reject after `ms` so a slow tool never blocks the others. */
export function withTimeout<T>(promise: Promise<T>, ms = LIST_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

/** Host of a URL, or undefined. Never returns scheme, port, path, userinfo or query. */
export function hostOf(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    return new URL(value.trim()).hostname || undefined;
  } catch {
    return undefined;
  }
}

/** Replace the home directory with `~` so paths do not leak the user name. */
export function displayPath(file: string, home: string): string {
  return file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
}

/** Short, redacted, home-free error text safe to return to the UI. */
export function safeError(err: unknown, home: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw.split(home).join("~")).replace(/\s+/g, " ").trim().slice(0, 300);
}

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$)|\.local$/;

/** Map an endpoint host to a provider. Unknown hosts keep their host as the label. */
export function providerForHost(host: string | undefined, nativeId: string, nativeLabel: string): DetectedProvider {
  if (!host) return { id: nativeId, label: nativeLabel, isOverride: false };
  const h = host.toLowerCase();
  const known: Array<[RegExp, string, string]> = [
    [/(^|\.)anthropic\.com$/, "anthropic", "Anthropic"],
    [/(^|\.)openai\.com$/, "openai", "OpenAI"],
    [/(^|\.)z\.ai$|(^|\.)bigmodel\.cn$/, "glm", "Z.AI (GLM)"],
    [/(^|\.)x\.ai$/, "grok", "xAI (Grok)"]
  ];
  for (const [re, id, label] of known) {
    if (re.test(h)) return { id, label, host, isOverride: id !== nativeId };
  }
  if (PRIVATE_HOST.test(h)) return { id: "local", label: "Local server", host, isOverride: nativeId !== "local" };
  return { id: "unknown", label: host, host, isOverride: true };
}

/** Read a JSON file. Missing file is `undefined`; unreadable or bad JSON throws. */
export async function readJsonIfExists(file: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

export async function readTextIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Modification time in ms, 0 when the file does not exist. */
export async function mtimeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return 0;
  }
}
