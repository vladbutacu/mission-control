import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AuthorAttemptBaseline } from "../core/tasks/steering-types.ts";
import { defaultBaseBranch, type PreparedWorkspace } from "../core/worktrees/worktrees.ts";

const execGit = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execGit("git", args, {
    cwd,
    timeout: 15_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  });
  return stdout.trim();
}

async function remoteRevision(cwd: string, branch: string): Promise<string | null> {
  if (!(await git(cwd, ["remote"])).split("\n").includes("origin")) return null;
  try {
    const head = await git(cwd, ["ls-remote", "--exit-code", "origin", `refs/heads/${branch}`]);
    return head.split(/\s+/)[0] ?? null;
  } catch (error) {
    if ((error as { code?: unknown }).code === 2) return null;
    throw new Error("Could not verify the task branch on origin.");
  }
}

export async function inspectAuthorAttempt(
  workspace: PreparedWorkspace,
  pending?: { revision: string; baseline: AuthorAttemptBaseline }
): Promise<AuthorAttemptBaseline> {
  const { branch, cwd } = workspace;
  if (!branch || await git(cwd, ["branch", "--show-current"]) !== branch) {
    throw new Error("The checked-out branch does not match the workflow's task branch.");
  }
  const revision = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
  const remote = await remoteRevision(cwd, branch);
  if (pending?.revision === revision && pending.baseline.branch === branch &&
      (remote === pending.baseline.remoteRevision || remote === revision)) return pending.baseline;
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
  if (await git(workspace.cwd, ["status", "--porcelain"])) {
    throw new Error("Uncommitted changes remain on the task branch.");
  }
  if (baseline.remoteRevision) {
    try {
      await git(workspace.cwd, ["merge-base", "--is-ancestor", baseline.remoteRevision, current.revision]);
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
      await git(workspace.cwd, ["status", "--porcelain"])) {
    throw new Error("The no-change result requires a clean, unchanged task branch with no prior publication.");
  }
  const baseBranch = await defaultBaseBranch(workspace.repoPath);
  if (await remoteRevision(workspace.cwd, baseBranch) !== baseline.revision) {
    throw new Error("The no-change result must be verified against the current origin base revision.");
  }
}
