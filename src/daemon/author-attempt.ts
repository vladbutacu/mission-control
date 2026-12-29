import { access, constants, lstat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { safeGitArgs } from "../core/agents/isolation/boundary.ts";
import { promisify } from "node:util";
import type { AuthorAttemptBaseline } from "../core/tasks/steering-types.ts";
import { defaultBaseBranch, type PreparedWorkspace } from "../core/worktrees/worktrees.ts";

const execGit = promisify(execFile);

export async function inspectGit(cwd: string, args: string[], timeout = 15_000, isolated = false): Promise<string> {
  const { stdout } = await execGit("git", isolated ? safeGitArgs(args) : args, {
    cwd,
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  });
  return stdout.endsWith("\0") ? stdout : stdout.trim();
}

export async function remoteRevision(cwd: string, branch: string): Promise<string | null> {
  if (!(await inspectGit(cwd, ["remote"])).split("\n").includes("origin")) return null;
  try {
    const head = await inspectGit(cwd, ["ls-remote", "--exit-code", "origin", `refs/heads/${branch}`]);
    return head.split(/\s+/)[0] ?? null;
  } catch (error) {
    if ((error as { code?: unknown }).code === 2) return null;
    throw new Error("Could not verify the task branch on origin.");
  }
}

export async function destinationHash(cwd: string): Promise<string> {
  const urls = await inspectGit(cwd, ["remote", "get-url", "--push", "--all", "origin"]);
  if (!urls || urls.includes("\n")) throw new Error("The ticket requires one push destination.");
  const gitDir = await inspectGit(cwd, ["rev-parse", "--absolute-git-dir"]);
  return createHash("sha256").update(gitDir + "\0" + urls).digest("hex");
}

export async function beginAuthorAttempt(
  workspace: PreparedWorkspace,
  pending?: { revision: string; baseline: AuthorAttemptBaseline }
): Promise<AuthorAttemptBaseline> {
  const lock = await inspectGit(workspace.cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index.lock"]);
  await access(workspace.cwd, constants.W_OK);
  await access(path.dirname(lock), constants.W_OK);
  const locked = await lstat(lock).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (locked) throw new Error(`Git cannot stage files while the worktree lock exists: ${lock}`);
  const baseline = await inspectAuthorAttempt(workspace);
  if (pending?.revision === baseline.revision && pending.baseline.branch === baseline.branch &&
      (baseline.remoteRevision === pending.baseline.remoteRevision || baseline.remoteRevision === baseline.revision))
    return pending.baseline;
  const { cwd } = workspace;
  const dirty = Boolean(await inspectGit(cwd, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"]));
  const hash = await destinationHash(cwd).catch(() => undefined);
  return { ...baseline, dirty, ...(hash ? { destinationHash: hash } : {}) };
}

export async function inspectAuthorAttempt(workspace: PreparedWorkspace): Promise<AuthorAttemptBaseline> {
  const { branch, cwd } = workspace;
  if (!branch || await inspectGit(cwd, ["branch", "--show-current"]) !== branch) {
    throw new Error("The checked-out branch does not match the workflow's task branch.");
  }
  const revision = await inspectGit(cwd, ["rev-parse", "--verify", "HEAD"]);
  const remote = await remoteRevision(cwd, branch);
  return { branch, revision, remoteRevision: remote };
}

export async function verifyAuthorAttempt(
  workspace: PreparedWorkspace,
  baseline: AuthorAttemptBaseline
): Promise<AuthorAttemptBaseline> {
  const current = await inspectAuthorAttempt(workspace);
  if (current.branch !== baseline.branch || current.revision === baseline.revision) {
    throw new Error("This implementation attempt did not produce a new revision on the expected branch.");
  }
  if (current.remoteRevision !== current.revision) {
    throw new Error("Origin does not contain this attempt's revision on the expected branch.");
  }
  if (await inspectGit(workspace.cwd, ["status", "--porcelain"])) {
    throw new Error("Uncommitted changes remain on the task branch.");
  }
  if (baseline.remoteRevision) {
    try {
      await inspectGit(workspace.cwd, ["merge-base", "--is-ancestor", baseline.remoteRevision, current.revision]);
    } catch {
      throw new Error("This attempt rewrote the previously published task branch.");
    }
  }
  return current;
}

export async function assertPublishedRevision(
  workspace: PreparedWorkspace,
  expected: { branch: string; revision: string }
): Promise<void> {
  const actual = await inspectAuthorAttempt(workspace);
  if (actual.branch !== expected.branch || actual.revision !== expected.revision || actual.remoteRevision !== expected.revision) {
    throw new Error("The task branch changed after its revision was validated.");
  }
}

export async function verifyNoChangeAttempt(
  workspace: PreparedWorkspace,
  baseline: AuthorAttemptBaseline
): Promise<void> {
  const actual = await inspectAuthorAttempt(workspace);
  if (!workspace.repoPath || actual.branch !== baseline.branch || actual.revision !== baseline.revision ||
      baseline.remoteRevision !== null || actual.remoteRevision !== null ||
      await inspectGit(workspace.cwd, ["status", "--porcelain"])) {
    throw new Error("The no-change result requires a clean, unchanged task branch with no prior publication.");
  }
  const baseBranch = await defaultBaseBranch(workspace.repoPath);
  if (await remoteRevision(workspace.cwd, baseBranch) !== baseline.revision) {
    throw new Error("The no-change result must be verified against the current origin base revision.");
  }
}
