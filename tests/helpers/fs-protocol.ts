import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ensureHarnessRepository } from "../../src/core/bootstrap/repository.ts";

/** One implementation of docs/specs/fs-protocol.md, driven through child processes. */
export interface FsProtocolImplementation {
  name: string;
  /** Command that starts a driver; the suite appends `<command> <json args>`. */
  command: string[];
  /** Optional features. A Rust driver sets these to false until it supports them. */
  capabilities: { afterCommit: boolean; faultInjection: boolean };
}

export const IMPLEMENTATIONS: FsProtocolImplementation[] = [
  {
    name: "ts",
    command: [
      process.execPath,
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      path.resolve(import.meta.dirname, "fs-protocol-driver.mjs")
    ],
    capabilities: { afterCommit: true, faultInjection: true }
  }
];

export interface DriverRun {
  child: ChildProcess;
  /** Resolves with the driver's one-line JSON answer (error text when the driver failed). */
  result: Promise<{ ok: boolean; result?: unknown; error?: string; code?: string }>;
}

export function runDriver(
  impl: FsProtocolImplementation,
  command: "withLock" | "writeJson" | "update" | "readLocked" | "nestedLock",
  args: Record<string, unknown>,
  env: Record<string, string> = {}
): DriverRun {
  const [bin, ...flags] = impl.command;
  const child = spawn(bin as string, [...flags, command], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "ignore"]
  });
  child.stdin?.on("error", () => undefined); // the child may exit or be killed before reading
  child.stdin?.end(JSON.stringify(args));
  let out = "";
  child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  const result = new Promise<{ ok: boolean; result?: unknown; error?: string; code?: string }>((resolve) => {
    child.on("close", (code, signal) => {
      try {
        resolve(JSON.parse(out.trim().split("\n").at(-1) ?? ""));
      } catch {
        resolve({ ok: false, error: `driver ended without an answer (code ${code}, signal ${signal})` });
      }
    });
  });
  return { child, result };
}

/** Disposable harness root, as AGENTS.md requires. Never reads ambient HARNESS_ROOT. */
export async function makeRoot(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), "harness-fs-protocol-"));
  await ensureHarnessRepository(root);
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

export async function waitForFile(file: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(file);
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

export async function readLines(file: string): Promise<string[]> {
  return (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
}

/** A pid that belonged to a process that has exited, for planting a dead holder's lock. */
export async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise((resolve) => child.on("close", resolve));
  return child.pid as number;
}
