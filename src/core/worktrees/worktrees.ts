import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { computeDefaultHarnessRoot } from "../bootstrap/repository.ts";
import { assertSafeGit, taskIsolation } from "../agents/isolation/boundary.ts";
import { execFile, spawn } from "node:child_process";
import { mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { safeExec, safeGit } from "../infra/git.ts";
import { ensureDir } from "../infra/fs.ts";
import type { HarnessTask } from "../types.ts";
import { stepIsReadOnlyInvestigation, stepModifiesRepo, stepUsesRepoWorkspace, type WorkflowStep } from "../workflows/index.ts";
import { isWorkflowPlanningStep, usesStructuredExecution } from "../workflows/review-policy.ts";

import { fastForwardWorktree, fetchOrigin, originBaseRef, refreshWorktreeFromMain, resolveComparisonBaseBranch } from "./base.ts";
export { defaultBaseBranch, resolveComparisonBaseBranch } from "./base.ts";

const execFileAsync = promisify(execFile);
const prepareLocks = new Map<string, Promise<void>>();

export interface PreparedWorkspace {
  /** Working directory the agent will run in. */
  cwd: string;
  /** Absolute path of the destination repo, when the task targets one. */
  repoPath?: string;
  /** Branch name created or reused for this task. Only set when repoPath is set. */
  branch?: string;
  /** True when prepareWorkspace had to create the worktree on this call. */
  created: boolean;
  /** Fetched base revision when the task branch points at it after preparation. */
  baseRevision?: string;
  /** True when the destination is a git repo (so push-flow applies). */
  isRepo: boolean;
}

export interface PrepareWorkspaceOptions {
  /** Absolute harness root used for fallback scratch dirs. */
  harnessRoot: string;
  /** Synchronize a clean author worktree before dispatch. */
  syncBase?: boolean;
}

function shortId(taskId: string): string {
  return taskId.replace(/-/g, "").slice(0, 12);
}

function branchSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

export function branchNameFor(task: HarnessTask): string {
  const id = shortId(task.id);
  const slug = branchSlug(task.title);
  return `harness/${slug ? `${slug}-${id}` : id}`;
}

export function worktreeRoots(harnessRoot: string): string[] {
  const local = path.join(harnessRoot, "data", "state", "worktrees");
  // Native builds can split absolute include paths at the space in Application Support.
  if (process.platform !== "darwin" || path.resolve(harnessRoot) !== computeDefaultHarnessRoot()) return [local];
  return [path.join(homedir(), ".local", "share", "mission-control", "worktrees"), local];
}

function insideHarness(root: string, dir: string) {
  return path.dirname(dir) === path.join(root, "data", "state", "worktrees");
}

export function worktreePathFor(harnessRoot: string, task: HarnessTask): string {
  const paths = worktreeRoots(harnessRoot).map(root => path.join(root, shortId(task.id)));
  return paths.find(candidate => existsSync(candidate)) ?? paths[0]!;
}

async function pickTargetDir(task: HarnessTask): Promise<string | undefined> {
  const first = task.targets[0];
  if (!first) return undefined;
  return first.kind === "directory" ? first.path : path.dirname(first.path);
}

async function gitTopLevel(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd: dir });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function isFreshTaskTurn(task: HarnessTask): boolean {
  return (task.turnCount ?? 0) === 0;
}

async function resolveComparablePath(candidate: string): Promise<string> {
  try {
    return await realpath(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

async function worktreeExists(repoPath: string, worktreeDir: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: repoPath });
    const target = await resolveComparablePath(worktreeDir);
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.startsWith("worktree ")) continue;
      const listed = await resolveComparablePath(line.slice(9));
      if (listed === target) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Keep an in-progress task worktree on its harness branch (implement → checks → review). */
async function ensureTaskBranchCheckedOut(worktreeDir: string, branch: string): Promise<void> {
  const current = (await safeGit(worktreeDir, ["branch", "--show-current"])).trim();
  if (current === branch) return;
  try {
    await execFileAsync("git", ["checkout", branch], { cwd: worktreeDir });
  } catch {
    await execFileAsync("git", ["switch", branch], { cwd: worktreeDir });
  }
}

async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["show-ref", "--verify", `refs/heads/${branch}`], { cwd: repoPath });
    return true;
  } catch {
    return false;
  }
}

/**
 * Idempotent: prepare an isolated workspace for a task turn.
 *
 * - Destination is a git repo → one worktree per task on `harness/<id>`, branched from
 *   `origin/<base>` after fetch. Fresh turns reset reused worktrees to the latest main;
 *   in-progress turns keep their branch tip across implement → checks → review.
 * - Destination is a non-repo dir → return the dir as-is, no git interaction.
 * - No destination at all → return a per-task scratch dir under state/scratch/.
 */
async function prepareScratchWorkspace(task: HarnessTask, harnessRoot: string): Promise<PreparedWorkspace> {
  const scratch = path.join(harnessRoot, "data", "state", "scratch", shortId(task.id));
  await ensureDir(harnessRoot, scratch);
  return { cwd: scratch, isRepo: false, created: false };
}

/**
 * Context steps inspect the task worktree when it exists and the project
 * checkout otherwise. Only repo steps create or update worktrees.
 */
async function prepareProjectContextWorkspace(
  task: HarnessTask,
  harnessRoot: string
): Promise<PreparedWorkspace> {
  const targetDir = await pickTargetDir(task);
  const repoPath = targetDir ? await gitTopLevel(targetDir) : task.repoPath;
  const cwd = worktreePathFor(harnessRoot, task);
  if (repoPath && task.branch && await safeGit(cwd, ["branch", "--show-current"]) === task.branch &&
      await worktreeExists(repoPath, cwd)) {
    return { cwd, repoPath, isRepo: false, created: false };
  }

  if (!targetDir) {
    return prepareScratchWorkspace(task, harnessRoot);
  }

  await ensureDir(targetDir, targetDir);
  return {
    cwd: repoPath ?? targetDir,
    ...(repoPath ? { repoPath } : {}),
    isRepo: false,
    created: false
  };
}

async function withPrepareLock<T>(worktreeDir: string, prepare: () => Promise<T>): Promise<T> {
  const previous = prepareLocks.get(worktreeDir);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  prepareLocks.set(worktreeDir, current);

  try {
    await previous;
    return await prepare();
  } finally {
    release();
    if (prepareLocks.get(worktreeDir) === current) {
      prepareLocks.delete(worktreeDir);
    }
  }
}

/**
 * Prepare an isolated git worktree on `harness/<id>` when the task targets a repo.
 */
export async function prepareWorkspace(
  task: HarnessTask,
  options: PrepareWorkspaceOptions
): Promise<PreparedWorkspace> {
  const targetDir = await pickTargetDir(task);
  if (!targetDir) {
    return prepareScratchWorkspace(task, options.harnessRoot);
  }

  const repoPath = await gitTopLevel(targetDir);
  if (!repoPath) {
    await ensureDir(targetDir, targetDir);
    return { cwd: targetDir, isRepo: false, created: false };
  }

  if (await taskIsolation(options.harnessRoot, task.projectId, task.id)) await assertSafeGit(repoPath);
  const worktreeDir = worktreePathFor(options.harnessRoot, task);
  const branch = (usesStructuredExecution(task.workflowRun) ? task.branch : undefined) ?? branchNameFor(task);
  return withPrepareLock(worktreeDir, async () => {
    const alreadyExists = await worktreeExists(repoPath, worktreeDir);
    if (alreadyExists) {
      if (!options.syncBase && isFreshTaskTurn(task)) {
        await refreshWorktreeFromMain(worktreeDir, repoPath);
        return { cwd: worktreeDir, repoPath, branch, isRepo: true, created: false };
      }
      await fetchOrigin(repoPath, options.syncBase);
      await ensureTaskBranchCheckedOut(worktreeDir, branch);
      const baseRevision = options.syncBase && await fastForwardWorktree(worktreeDir, repoPath);
      return { cwd: worktreeDir, repoPath, branch, isRepo: true, created: false, ...(baseRevision ? { baseRevision } : {}) };
    }

    await fetchOrigin(repoPath, options.syncBase);
    if (insideHarness(options.harnessRoot, worktreeDir)) {
      await rm(worktreeDir, { recursive: true, force: true });
    } else if (existsSync(worktreeDir)) {
      throw new Error("Unregistered worktree path already exists. Review it before continuing.");
    }
    await mkdir(path.dirname(worktreeDir), { recursive: true, mode: 0o700 });
    const baseRef = await originBaseRef(repoPath);
    let baseRevision: string | undefined;
    if (await branchExists(repoPath, branch)) {
      if (!options.syncBase && isFreshTaskTurn(task)) {
        await execFileAsync("git", ["branch", "-f", branch, baseRef], { cwd: repoPath });
      }
      await execFileAsync("git", ["worktree", "add", worktreeDir, branch], { cwd: repoPath });
      if (options.syncBase) baseRevision = await fastForwardWorktree(worktreeDir, repoPath);
    } else {
      await execFileAsync("git", ["worktree", "add", "-b", branch, worktreeDir, baseRef], { cwd: repoPath });
    }

    return { cwd: worktreeDir, repoPath, branch, isRepo: true, created: true, ...(baseRevision ? { baseRevision } : {}) };
  });
}

/**
 * Pick a workspace for a workflow step. Same rules for interactive and headless:
 * Repo steps use the task's isolated worktree. Context steps reuse it
 * without creating or changing it.
 */
export async function prepareStepWorkspace(
  task: HarnessTask,
  step: WorkflowStep,
  options: PrepareWorkspaceOptions
): Promise<PreparedWorkspace> {
  const structuredPlanning = usesStructuredExecution(task.workflowRun) && isWorkflowPlanningStep(step, task.workflowRun);
  if (structuredPlanning || stepIsReadOnlyInvestigation(step) || !stepUsesRepoWorkspace(step, task)) {
    return prepareProjectContextWorkspace(task, options.harnessRoot);
  }

  const targetDir = await pickTargetDir(task);
  if (!targetDir) {
    return prepareScratchWorkspace(task, options.harnessRoot);
  }

  const repoPath = await gitTopLevel(targetDir);
  if (!repoPath) {
    await ensureDir(targetDir, targetDir);
    return { cwd: targetDir, isRepo: false, created: false };
  }

  return prepareWorkspace(task, { ...options, syncBase: options.syncBase === true && step.kind === "agent_turn" && stepModifiesRepo(step) });
}

/**
 * Best-effort cleanup. Idempotent and safe to call multiple times.
 */
export async function cleanupWorkspace(
  task: HarnessTask,
  options: PrepareWorkspaceOptions
): Promise<void> {
  const targetDir = (await pickTargetDir(task)) ?? task.repoPath;
  if (!targetDir) {
    const scratch = path.join(options.harnessRoot, "data", "state", "scratch", shortId(task.id));
    await rm(scratch, { recursive: true, force: true });
    return;
  }
  const repoPath = task.repoPath ?? (await gitTopLevel(targetDir));
  if (!repoPath) return;
  const worktreeDir = worktreePathFor(options.harnessRoot, task);
  try {
    await execFileAsync("git", ["worktree", "remove", "--force", worktreeDir], { cwd: repoPath });
  } catch {
    /* ignore — worktree may already be gone */
  }
  if (insideHarness(options.harnessRoot, worktreeDir)) await rm(worktreeDir, { recursive: true, force: true });
}

export interface PostTurnGitState {
  /** Number of commits ahead of the remote tracking branch (or HEAD if no remote). */
  commitCount: number;
  /** True when the local branch has commits the remote does not. */
  hasUnpushedCommits: boolean;
  /** True when tracked or untracked worktree changes remain. */
  hasUncommittedChanges: boolean;
  /** Raw `git status --porcelain` output for diagnostics. */
  status: string;
  /** Current HEAD sha or undefined when not in a repo. */
  headSha?: string;
  /** Diff against the base branch (truncated to maxDiffBytes). */
  diff: string;
  /** Branch name. */
  branch?: string;
  /** True when the agent pushed during this turn (remote points at headSha). */
  pushed: boolean;
}

const MAX_DIFF_BYTES = 64 * 1024;

/**
 * After a turn completes, inspect the worktree to figure out whether the agent
 * actually committed and pushed. Used by the processor to decide the next status.
 */
export async function inspectPostTurnGit(prepared: PreparedWorkspace): Promise<PostTurnGitState | null> {
  if (!prepared.isRepo) return null;
  const cwd = prepared.cwd;
  const branch = prepared.branch;

  const headSha = (await safeGit(cwd, ["rev-parse", "HEAD"])).trim() || undefined;
  const status = (await safeGit(cwd, ["status", "--porcelain"])).trim();
  const remoteSha = branch
    ? (await safeGit(cwd, ["rev-parse", `origin/${branch}`])).trim() || undefined
    : undefined;
  const baseBranch = prepared.repoPath ? await resolveComparisonBaseBranch(prepared.repoPath) : "main";

  const aheadOfBase = parseInt(
    (await safeGit(cwd, ["rev-list", "--count", `${baseBranch}..HEAD`])).trim() || "0",
    10
  ) || 0;

  const aheadOfRemote = remoteSha
    ? parseInt((await safeGit(cwd, ["rev-list", "--count", `${remoteSha}..HEAD`])).trim() || "0", 10) || 0
    : aheadOfBase;

  const diffRaw = await safeExec(cwd, "git", ["diff", "--no-color", `${baseBranch}...HEAD`]);
  const diff = diffRaw.length > MAX_DIFF_BYTES ? `${diffRaw.slice(0, MAX_DIFF_BYTES)}\n[diff truncated]` : diffRaw;

  return {
    commitCount: aheadOfBase,
    hasUnpushedCommits: aheadOfRemote > 0,
    hasUncommittedChanges: status.length > 0,
    status,
    ...(headSha !== undefined ? { headSha } : {}),
    diff,
    ...(branch !== undefined ? { branch } : {}),
    pushed: !!remoteSha && aheadOfRemote === 0 && aheadOfBase > 0
  };
}

/**
 * Run a child process and capture combined stdout/stderr. Used by checks.
 *
 * When `timeoutMs` is given, a command that has not exited by then is SIGKILLed and
 * the promise resolves with a non-zero `exitCode` (124) and `timedOut: true`. The kill
 * targets the whole process group (`detached`): a check like `npm run dev` spawns its
 * real command as a grandchild, and killing only the direct child leaves that
 * grandchild orphaned, holding the stdio pipes open so `close` never fires and the
 * timeout never actually bounds the run (seen on Linux where the wrapper forks rather
 * than execs). Mirrors `runSingleHook` in review/hooks.ts. Omitting `timeoutMs`
 * preserves the unbounded behaviour git operations rely on; `detached` is applied only
 * when a timeout is set so those callers spawn byte-for-byte as before.
 */
export function runShell(
  command: string,
  args: string[],
  cwd: string,
  onChunk?: (chunk: string) => void,
  timeoutMs?: number,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ exitCode: number; output: string; timedOut?: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      ...(timeoutMs && timeoutMs > 0 ? { detached: true } : {})
    });
    let output = "";
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
        resolve({ exitCode: 124, output: `${output}\n[timed out after ${timeoutMs}ms, killed]`, timedOut: true });
      }, timeoutMs);
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      onChunk?.(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      output += chunk;
      onChunk?.(chunk);
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ exitCode: 1, output: `${output}\n${err.message}` });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ exitCode: typeof code === "number" ? code : 1, output, ...(timedOut ? { timedOut } : {}) });
    });
  });
}
