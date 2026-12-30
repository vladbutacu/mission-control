import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { containedPath } from "../core/paths/contained.ts";
import { omitTaskKeys } from "../core/tasks/execution-state.ts";
import type { ProcessOptions } from "./types.ts";
import { getTask } from "../core/tasks/store.ts";
import { listAllRuns } from "../core/tasks/runs.ts";
import type { AuthorAttemptBaseline } from "../core/tasks/steering-types.ts";
import type { HarnessTask } from "../core/types.ts";
import { reviewPlanArtifact, usesStructuredExecution } from "../core/workflows/review-policy.ts";
import { worktreePathFor } from "../core/worktrees/worktrees.ts";
import { destinationHash } from "./author-attempt.ts";
import { smallText } from "../runners/small-text.ts";

const exec = promisify(execFile);
const changed = "The ticket workspace changed. Review the edits again before retrying.";

async function snapshot(root: string, task: HarnessTask, phase: "finished" | "settling" | "followup" = "finished") {
  const workflow = task.workflowRun;
  const active = task.activeSteeringAttempt;
  if (!workflow || !usesStructuredExecution(workflow) || task.pendingNativeHandoff ||
      !active || active.phase !== phase || active.scopeChange || active.runId !== task.runId ||
      active.stepId !== workflow.currentStepId || !task.repoPath || !task.branch?.startsWith("harness/")) return;
  const last = (await listAllRuns(root)).find(r => r.id === active.runId && r.taskId === task.id);
  // A completed provider turn can still leave the workflow blocked after its last follow-up.
  const restoring = phase === "followup" && active.checkpoint && last?.status === "interrupted" && !last.providerPid;
  if (!last || (!restoring && last.status !== "blocked" && last.status !== "completed") ||
      last.authorResult || last.stepId !== active.stepId || !last.authorBaseline) return;
  const cwd = worktreePathFor(root, task);
  const directory = await lstat(cwd).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return undefined;
  });
  if (!directory) return;
  if (!directory.isDirectory()) throw new Error(changed);
  const git = async (...args: string[]) =>
    (await exec("git", ["--no-optional-locks", ...args], { cwd, timeout: 15000 })).stdout.trimEnd();
  const status = await git("status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z");
  if (!status) return;
  const baseline = last.authorBaseline;
  const destination = await destinationHash(cwd);
  const gitDir = await git("rev-parse", "--absolute-git-dir");
  if (task.branch !== baseline.branch || await git("branch", "--show-current") !== task.branch ||
      await git("rev-parse", "HEAD") !== baseline.revision ||
      (baseline.destinationHash && destination !== baseline.destinationHash) ||
      await realpath(cwd) !== await realpath(await git("rev-parse", "--show-toplevel")) ||
      await realpath(await git("rev-parse", "--path-format=absolute", "--git-common-dir")) !==
        await realpath((await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: task.repoPath })).stdout.trim()))
    throw new Error("Review the ticket branch and repository before retrying.");

  const entries = status.split("\0").filter(Boolean);
  if (entries.length > 100) throw new Error("Review the large set of workspace changes before retrying.");
  const files = [];
  for (const entry of entries) {
    const file = entry.slice(3);
    if (![" M", "??", " D"].includes(entry.slice(0, 2)) || /[\p{Cc}\p{Cf}\ufffd]/u.test(file))
      throw new Error("Review staged, conflicting or unsupported changes before retrying.");
    if (entry.startsWith(" D")) {
      files.push({ path: file, deleted: true });
      continue;
    }
    const full = containedPath(cwd, file);
    if (!full) throw new Error(changed);
    const { text, hash } = await smallText(full);
    if (createHash("sha256").update(text).digest("hex") !== hash)
      throw new Error("Review the file encoding before retrying.");
    files.push({ path: file, mode: (await lstat(full)).mode, text, hash });
  }
  const data = JSON.stringify({
    task: task.id, run: last.id, workflow: workflow.workflowId, step: active.stepId,
    plan: reviewPlanArtifact(workflow)?.version, policy: workflow.reviewPolicy?.revision,
    baseline, destination, files
  });
  const token = createHash("sha256").update(data).digest("hex");
  return { token, files, data, gitDir, baseline, destination };
}

function editKey(files: { path: string; hash?: string | null }[]) {
  return createHash("sha256").update(JSON.stringify(files.map(file => [file.path, file.hash ?? null]).sort())).digest("hex");
}

function workspaceFileKey(files: { path: string; mode?: number; hash?: string }[]) {
  return createHash("sha256").update(JSON.stringify(files.map(file =>
    [file.path, file.mode, file.hash]).sort())).digest("hex");
}

export async function workspaceCheckpoint(root: string, task: HarnessTask, phase: "settling" | "followup") {
  const result = await snapshot(root, task, phase);
  const workflow = task.workflowRun;
  if (!result || !workflow) return;
  return createHash("sha256").update(JSON.stringify({
    task: task.id, workflow: workflow.workflowId, step: workflow.currentStepId,
    plan: reviewPlanArtifact(workflow), policy: workflow.reviewPolicy, decision: workflow.planDecision,
    contract: workflow.executionContract, contractBase: workflow.executionContractBaseRevision,
    baseline: result.baseline, destination: result.destination, files: workspaceFileKey(result.files)
  })).digest("hex");
}

export async function progressKey(root: string, task: HarnessTask, phase: "settling" | "followup") {
  const result = await snapshot(root, task, phase);
  if (!result) return;
  if (editKey(result.files) === editKey(result.baseline.reviewedEdits ?? [])) return;
  return workspaceFileKey(result.files);
}

export function reworkReviewId(task: HarnessTask): string | undefined {
  const review = task.automatedReviewRevision;
  const rework = task.reviewRemediation;
  return review?.decision === "changes_requested" && rework?.reviewedRevision === review.revision &&
    rework.authorStepId === task.workflowRun?.currentStepId ? review.runId : undefined;
}

// Keep the persisted block until the new run owns the task. Only the reviewed dispatch sees a runnable copy.
export function retryTask(task: HarnessTask, retry: NonNullable<ProcessOptions["retryFrom"]>): HarnessTask | null {
  const active = task.activeSteeringAttempt;
  if (task.runId !== retry.runId || task.blockedReason !== retry.reason ||
      task.workflowRun?.currentStepId !== retry.stepId || task.pausedAt || task.interruptedAt ||
      active?.runId !== retry.runId || active.stepId !== retry.stepId || active.phase !== "finished" ||
      active.scopeChange || active.pauseRequestedAt) return null;
  const reviewId = reworkReviewId(task);
  return {
    ...omitTaskKeys(task, ["blockedReason", "completedAt"]),
    resumeAttempts: retry.attempts,
    resumeAttemptsStepId: retry.stepId,
    ...(reviewId ? { resumeAttemptsReviewRunId: reviewId } : {})
  };
}

export async function retryPreview(root: string, id: string) {
  const task = await getTask(root, id);
  const result = task?.blockedReason ? await snapshot(root, task) : undefined;
  return result ? { token: result.token, files: result.files.map(f => f.path) } : null;
}

export async function checkRetry(root: string, task: HarnessTask, token?: string) {
  const result = task.blockedReason ? await snapshot(root, task) : undefined;
  if (result?.token !== token) throw new Error(changed);
}

export async function preserveRetry(root: string, task: HarnessTask, token: string,
  baseline: AuthorAttemptBaseline) {
  const result = await snapshot(root, task);
  if (!result || result.token !== token || baseline.destinationHash !== result.destination ||
      baseline.remoteRevision !== result.baseline.remoteRevision || baseline.revision !== result.baseline.revision)
    throw new Error(changed);
  const file = path.join(result.gitDir, "retry-" + token + ".json");
  try {
    await writeFile(file, result.data, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST" || !(await lstat(file)).isFile() ||
        await readFile(file, "utf8") !== result.data) throw e;
  }
  return result.files.map(f => ({ path: f.path, hash: f.hash ?? null }));
}
