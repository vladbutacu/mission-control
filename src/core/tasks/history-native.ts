import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { HistoryEvent } from "./review-inbox.ts";

/**
 * Optional read-only page scan in the `mc-history` executable (crates/mc-history).
 * Off unless MC_NATIVE_HISTORY=1. Every failure except a caller abort reports a fallback
 * reason, and the caller then runs the TypeScript scan, so a missing binary never breaks history.
 */

const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface NativeHistoryKey { eventTime: string; id: string }

export interface NativeHistoryRequest {
  root: string;
  segments: Array<{ file: string; first: NativeHistoryKey; last: NativeHistoryKey }>;
  cursor?: NativeHistoryKey | undefined;
  pageSize: number;
  maxSegments: number;
  filters: {
    taskId?: string | undefined;
    projectId?: string | undefined;
    runId?: string | undefined;
    actor?: string | undefined;
    action?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    terms: string[];
  };
}

export type NativeHistoryOutcome =
  | { ok: true; entries: HistoryEvent[]; next: NativeHistoryKey | null }
  | { ok: false; reason: string };

export interface NativeHistoryOptions {
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  binary?: string;
}

export function nativeHistoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["MC_NATIVE_HISTORY"] === "1";
}

// shortcut: the default path only resolves from a source checkout; packaged installs set
// MC_NATIVE_HISTORY_BIN until binary distribution is designed (see docs/decisions/0005).
function defaultBinary(env: NodeJS.ProcessEnv): string {
  if (env["MC_NATIVE_HISTORY_BIN"]) return env["MC_NATIVE_HISTORY_BIN"];
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../target/release", process.platform === "win32" ? "mc-history.exe" : "mc-history");
}

function isKey(value: unknown): value is NativeHistoryKey {
  const key = value as Partial<NativeHistoryKey> | null;
  return typeof key?.eventTime === "string" && typeof key.id === "string";
}

function parseResponse(text: string): NativeHistoryOutcome {
  let value: { entries?: unknown; next?: unknown };
  try {
    value = JSON.parse(text) as typeof value;
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  if (!Array.isArray(value.entries) || !(value.next === null || isKey(value.next))) return { ok: false, reason: "invalid-shape" };
  return { ok: true, entries: value.entries as HistoryEvent[], next: value.next };
}

/** Run one page scan. Rejects only when `signal` aborts; any other failure resolves `ok: false`. */
export function queryHistoryNative(request: NativeHistoryRequest, options: NativeHistoryOptions = {}): Promise<NativeHistoryOutcome> {
  const { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const binary = options.binary ?? defaultBinary(process.env);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    if (!existsSync(binary)) return resolve({ ok: false, reason: "missing-binary" });
    // The child stops by itself at the deadline, at stdin EOF, or when its stdout pipe breaks,
    // so a parent that dies cannot leave it running.
    const child = spawn(binary, ["--deadline-ms", String(timeoutMs)], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    let outBytes = 0;
    let errText = "";
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      child.kill("SIGKILL");
      settle();
    };
    const fail = (reason: string): void => finish(() => resolve({ ok: false, reason }));
    const onAbort = (): void => finish(() => reject(signal?.reason ?? new DOMException("Aborted", "AbortError")));
    const timer = setTimeout(() => fail("timeout"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", () => fail("spawn-failed"));
    child.stdin.on("error", () => undefined); // a child that exits early closes the pipe: EPIPE
    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_STDOUT_BYTES) return fail("stdout-too-large");
      out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errText.length < MAX_STDERR_BYTES) errText += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - errText.length);
    });
    child.on("close", (code, killSignal) => {
      if (settled) return;
      if (code !== 0) return fail(`exit-${code ?? killSignal ?? "unknown"}${errText ? `: ${errText.trim().slice(0, 200)}` : ""}`);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(out));
      } catch {
        return fail("invalid-utf8");
      }
      const outcome = parseResponse(text);
      finish(() => resolve(outcome));
    });
    child.stdin.end(JSON.stringify(request));
  });
}
