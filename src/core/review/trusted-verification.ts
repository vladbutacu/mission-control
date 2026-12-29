import { verifyCheckout, protectedCommand } from "./verification-checkout.ts";
import { taskIsolation } from "../agents/isolation/boundary.ts";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { withFileLock, writeJsonFile } from "../infra/fs.ts";
import { readIsolation } from "../agents/isolation/policy.ts";
import { runIsolatedCheck } from "../agents/isolation/runtime.ts";

const exec = promisify(execFile);

export interface TrustedVerificationPolicy {
  version: 1;
  checks: { id: string; timeoutMs: number; script: string }[];
}

export interface TrustedVerificationEvidence {
  policyDigest: string;
  revision: string;
  tree: string;
  results: { id: string; commandDigest: string; status: "passed" | "failed" | "timeout" }[];
}

interface ApprovedPolicy {
  policy: TrustedVerificationPolicy;
  digest: string;
  approvedAt: string;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function policyPath(root: string, projectId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error("Invalid project ID.");
  return path.join(root, "data", "state", "projects", projectId, "trusted-verification.json");
}

export function parseTrustedPolicy(value: unknown): TrustedVerificationPolicy {
  if (!value || typeof value !== "object") throw new Error("Invalid trusted verification policy.");
  const policy = value as Partial<TrustedVerificationPolicy>;
  if (policy.version !== 1 || !Array.isArray(policy.checks) || !policy.checks.length || policy.checks.length > 50)
    throw new Error("A trusted policy requires at least one check.");
  const checks = policy.checks.map(check => {
    if (!check || typeof check.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(check.id) ||
        typeof check.script !== "string" || !check.script.trim() || check.script.length > 100_000 ||
        !Number.isSafeInteger(check.timeoutMs) || check.timeoutMs < 100 || check.timeoutMs > 3_600_000)
      throw new Error("Invalid trusted verification check.");
    return { id: check.id, timeoutMs: check.timeoutMs, script: check.script };
  });
  if (new Set(checks.map(check => check.id)).size !== checks.length) throw new Error("Duplicate check ID.");
  return { version: 1, checks };
}

export function trustedPolicyDigest(policy: TrustedVerificationPolicy): string {
  return hash(JSON.stringify(parseTrustedPolicy(policy)));
}

async function readPolicy(root: string, projectId: string | undefined): Promise<ApprovedPolicy | undefined> {
  if (!projectId) return undefined;
  let raw: string;
  try {
    raw = await readFile(policyPath(root, projectId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const stored = JSON.parse(raw) as ApprovedPolicy;
  const policy = parseTrustedPolicy(stored.policy);
  if (stored.digest !== trustedPolicyDigest(policy) || !stored.approvedAt)
    throw new Error("The approved trusted verification policy is invalid.");
  return { ...stored, policy };
}

/** Approval binds the exact proposal and rejects concurrent policy changes. */
export async function approveTrustedVerification(
  root: string, projectId: string, proposal: TrustedVerificationPolicy, approvedDigest: string, expectedDigest: string | null
): Promise<void> {
  const policy = parseTrustedPolicy(proposal);
  const digest = trustedPolicyDigest(policy);
  if (digest !== approvedDigest) throw new Error("The proposed policy changed before approval.");
  const file = policyPath(root, projectId);
  await withFileLock(root, file, async () => {
    const current = await readPolicy(root, projectId);
    if ((current?.digest ?? null) !== expectedDigest) throw new Error("The approved policy changed. Review it again.");
    await writeJsonFile(root, file, { policy, digest, approvedAt: new Date().toISOString() });
  });
}

export async function readTrustedVerification(root: string, projectId: string): Promise<ApprovedPolicy | undefined> {
  return readPolicy(root, projectId);
}

async function inspectTree(cwd: string, revision: string): Promise<string> {
  const git = async (...args: string[]) => (await exec("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, timeout: 15_000 })).stdout.trim();
  if (!/^[a-f0-9]{40,64}$/.test(revision) || await git("rev-parse", "HEAD") !== revision ||
      await git("status", "--porcelain", "--untracked-files=all"))
    throw new Error("Trusted verification requires the clean, exact delivered revision.");
  return git("rev-parse", "HEAD^{tree}");
}

function runCheck(cwd: string, check: TrustedVerificationPolicy["checks"][number], signal?: AbortSignal): Promise<"passed" | "failed" | "timeout"> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, protectedCommand(check.script), {
      ...(signal && { signal }),
      cwd, detached: process.platform !== "win32", stdio: "ignore",
      env: { PATH: process.env["PATH"] ?? "", ...(process.platform === "win32" ? { SystemRoot: process.env["SystemRoot"] } : {}) }
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { child.kill("SIGKILL"); }
    }, check.timeoutMs);
    child.once("error", () => { clearTimeout(timer); resolve("failed"); });
    child.once("close", code => {
      clearTimeout(timer);
      resolve(timedOut ? "timeout" : code === 0 ? "passed" : "failed");
    });
  });
}

/** Scripts come from the approved state snapshot, never the candidate checkout. */
export async function runTrustedVerification(
  root: string, projectId: string | undefined, cwd: string, revision: string, isolated = false, taskId?: string, signal?: AbortSignal
): Promise<TrustedVerificationEvidence | undefined> {
  const approved = await readPolicy(root, projectId);
  if (!approved) return undefined;
  const isolation = taskId ? await taskIsolation(root, projectId, taskId) : await readIsolation(root, projectId);
  if (isolated && !isolation) throw new Error("Trusted verification requires an isolated executor for isolated workspaces.");
  const tree = await inspectTree(cwd, revision);
  const results: TrustedVerificationEvidence["results"] = [];
  for (const check of approved.policy.checks) {
    const status = await verifyCheckout(cwd, revision, tree, clean => isolation
      ? runIsolatedCheck(isolation.policy, clean, ["node", ...protectedCommand(check.script)], check.timeoutMs, "", undefined, signal)
          .then(result => result.timedOut ? "timeout" as const : result.exitCode === 0 ? "passed" as const : "failed" as const)
      : runCheck(clean, check, signal), signal);
    results.push({ id: check.id, commandDigest: hash(check.script), status });
  }
  if ((await readIsolation(root, projectId))?.digest !== isolation?.digest)
    throw new Error("Isolation policy changed during verification.");
  if (await inspectTree(cwd, revision) !== tree) throw new Error("The revision changed during trusted verification.");
  const current = await readPolicy(root, projectId);
  if (current?.digest !== approved.digest) throw new Error("The trusted policy changed during verification.");
  return { policyDigest: approved.digest, revision, tree, results };
}

export type RecordedVerification = "passed" | "failed" | "unavailable" | "superseded" | "skipped";

function evidenceVerdict(
  approved: ApprovedPolicy | undefined, revision: string, evidence: TrustedVerificationEvidence | undefined
): RecordedVerification {
  if (!approved) return evidence ? "superseded" : "skipped";
  if (!evidence) return "unavailable";
  if (evidence.policyDigest !== approved.digest || evidence.revision !== revision) return "superseded";
  if (!/^[a-f0-9]{40,64}$/.test(evidence.tree) || evidence.results.length !== approved.policy.checks.length ||
      !approved.policy.checks.every((check, index) => {
        const result = evidence.results[index];
        return result?.id === check.id && result.commandDigest === hash(check.script);
      })) return "unavailable";
  return evidence.results.every(result => result.status === "passed") ? "passed" : "failed";
}

/** Reports the recorded result without asserting the current workspace tree. */
export async function recordedVerification(
  root: string, projectId: string | undefined, revision: string, evidence: TrustedVerificationEvidence | undefined
): Promise<RecordedVerification> {
  return evidenceVerdict(await readPolicy(root, projectId), revision, evidence);
}

export async function assertTrustedVerification(
  root: string, projectId: string | undefined, cwd: string, revision: string, evidence: TrustedVerificationEvidence | undefined
): Promise<void> {
  const verdict = await recordedVerification(root, projectId, revision, evidence);
  if (verdict === "skipped") return;
  if (verdict !== "passed" || !evidence || evidence.tree !== await inspectTree(cwd, revision))
    throw new Error("The delivered revision lacks passing evidence for the current trusted verification policy.");
}
