import { failureExcerpt } from "./check-diagnostics.ts";
import path from "node:path";
import { dependencyEnvironment } from "../worktrees/dependency-runtime.ts";
import { runShell } from "../worktrees/worktrees.ts";
import { runIsolatedCheck } from "../agents/isolation/runtime.ts";
import type { IsolationPolicy } from "../agents/isolation/policy.ts";
import type { CheckOutcome, CheckPlan, CheckRunResult, CheckSummary } from "./checks.ts";

const MAX_OUTPUT_BYTES = 32 * 1024;
/**
 * Per-command wall-clock backstop. The gate now runs commands discovered from
 * manifests, docs, and CI (not just operator-authored ones), and the executor spawns
 * with `shell: false`; a command that does not exit on its own would otherwise hang
 * the gate indefinitely. Ten minutes is well beyond any single verification command
 * expected within one turn, so it only ever bounds a genuine hang (a watch script that
 * slipped classification, a dev server, a prompt blocking on stdin) rather than
 * false-failing a legitimate suite.
 */
const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60 * 1000;

function clipOutput(output: string): string {
  if (output.length <= MAX_OUTPUT_BYTES) return output;
  return `${output.slice(0, MAX_OUTPUT_BYTES)}\n[output truncated]`;
}

function parseCommand(command: string): { cmd: string | null; args: string[] } {
  const argv = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  const cmd = argv.shift();
  const args = argv.map((arg) => arg.replace(/^['"]|['"]$/g, ""));
  return { cmd: cmd ?? null, args };
}

/**
 * Execute a resolved check plan against `workspacePath`. Unavailable checks are
 * recorded as explicit skips (never a silent pass). A plan with no runnable
 * checks returns `outcome: "noChecks"` rather than pretending to pass. Extracted
 * so both the workspace-local and project-scoped runners share one execution path.
 */
export async function runCheckPlan(
  plan: CheckPlan,
  workspacePath: string,
  onChunk?: (chunk: string) => void,
  isolation?: IsolationPolicy,
  signal?: AbortSignal
): Promise<CheckSummary> {
  const results: CheckRunResult[] = [];

  for (const spec of plan.checks) {
    if (!spec.available) {
      results.push({
        name: spec.name,
        command: spec.command,
        status: "skipped",
        exitCode: 0,
        output: "",
        ...(spec.skipReason ? { skipReason: spec.skipReason } : {})
      });
      continue;
    }

    const { cmd, args } = parseCommand(spec.command);
    if (!cmd) continue;
    const runCwd = spec.cwd ? path.resolve(workspacePath, spec.cwd) : workspacePath;
    onChunk?.(`\n[check] ${spec.name}: ${spec.command}\n`);
    const { exitCode, output, timedOut } = isolation
      ? await runIsolatedCheck(isolation, workspacePath, [cmd, ...args], DEFAULT_CHECK_TIMEOUT_MS, spec.cwd, onChunk, signal)
      : await runShell(cmd, args, runCwd, onChunk, DEFAULT_CHECK_TIMEOUT_MS, dependencyEnvironment(workspacePath, process.env));
    signal?.throwIfAborted();
    results.push({
      name: spec.name,
      command: spec.command,
      status: exitCode === 0 ? "passed" : "failed",
      exitCode,
      ...(exitCode !== 0 && timedOut ? { timedOut: true } : {}),
      output: exitCode === 0 ? clipOutput(output) : failureExcerpt(output, MAX_OUTPUT_BYTES)
    });
    if (exitCode !== 0 && spec.fatal) break;
  }

  const executed = results.filter((result) => result.status !== "skipped");
  const failed = results.some((result) => result.status === "failed");
  const outcome: CheckOutcome = executed.length === 0 ? "noChecks" : failed ? "failed" : "validated";

  return {
    outcome,
    pass: outcome !== "failed",
    skipped: outcome === "noChecks",
    source: plan.source,
    results,
    maxRounds: plan.maxRounds,
    ...(plan.resolutionNote ? { resolutionNote: plan.resolutionNote } : {})
  };
}
