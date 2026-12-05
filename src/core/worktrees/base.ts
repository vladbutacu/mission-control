import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Base branch for comparing a task branch against mainline (prefers main/master). */
export async function resolveComparisonBaseBranch(repoPath: string): Promise<string> {
  for (const candidate of ["main", "master"]) {
    try {
      await execFileAsync("git", ["rev-parse", "--verify", candidate], { cwd: repoPath });
      return candidate;
    } catch {
      /* try next */
    }
  }
  return defaultBaseBranch(repoPath);
}

export async function defaultBaseBranch(repoPath: string): Promise<string> {
  // Prefer origin/HEAD when set, then local main/master, before falling back to HEAD.
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "origin/HEAD"], { cwd: repoPath });
    const ref = stdout.trim();
    if (ref) return ref.replace(/^origin\//, "");
  } catch {
    /* fall through */
  }
  for (const candidate of ["main", "master"]) {
    try {
      await execFileAsync("git", ["rev-parse", "--verify", candidate], { cwd: repoPath });
      return candidate;
    } catch {
      /* try next */
    }
  }
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoPath });
    const ref = stdout.trim();
    if (ref) return ref;
  } catch {
    /* fall through */
  }
  return "main";
}

function gitErrorDetail(error: unknown): string {
  return (error as { stderr?: string }).stderr?.trim() || (error instanceof Error ? error.message : String(error));
}

export async function fetchOrigin(repoPath: string, required = false): Promise<void> {
  const options = {
    cwd: repoPath,
    timeout: 15_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", GCM_INTERACTIVE: "never" }
  };
  if (required) {
    const { stdout } = await execFileAsync("git", ["remote"], options);
    if (!stdout.split(/\r?\n/).includes("origin")) return;
  }
  try {
    await execFileAsync("git", ["fetch", "origin"], options);
  } catch (error) {
    if (required) {
      throw new WorktreeBaseUpdateError(`Could not fetch origin. ${gitErrorDetail(error)}`, { cause: error });
    }
  }
}

/** Prefer origin/<base> after fetch; fall back to the local branch when offline. */
export async function originBaseRef(repoPath: string, baseBranch?: string): Promise<string> {
  const branch = baseBranch ?? (await defaultBaseBranch(repoPath));
  const originRef = `origin/${branch}`;
  try {
    await execFileAsync("git", ["rev-parse", "--verify", originRef], { cwd: repoPath });
    return originRef;
  } catch {
    return branch;
  }
}

/**
 * Align a task worktree with the latest main before a fresh turn.
 * In-progress tasks (turnCount > 0) keep their branch tip so implement → checks → review stay consistent.
 */
export async function refreshWorktreeFromMain(worktreeDir: string, repoPath: string): Promise<void> {
  await fetchOrigin(repoPath);
  const baseBranch = await defaultBaseBranch(repoPath);
  const baseRef = await originBaseRef(repoPath, baseBranch);
  await execFileAsync("git", ["reset", "--hard", baseRef], { cwd: worktreeDir });
}

export class WorktreeBaseUpdateError extends Error {}

export async function fastForwardWorktree(cwd: string, repoPath: string): Promise<string | undefined> {
  const branch = await defaultBaseBranch(repoPath);
  const baseRef = await originBaseRef(repoPath, branch);
  async function git(...args: string[]): Promise<string> {
    return (await execFileAsync("git", args, { cwd, timeout: 15_000 })).stdout.trim();
  }

  try {
    const base = (await execFileAsync("git", ["rev-parse", "--verify", `${baseRef}^{commit}`], {
      cwd: repoPath, timeout: 15_000
    })).stdout.trim();
    const [ahead, behind] = (await git("rev-list", "--left-right", "--count", `HEAD...${base}`)).split(/\s+/);
    if (ahead !== "0") return undefined;
    if (behind === "0") return base;
    if (await git("--no-optional-locks", "status", "--porcelain", "--untracked-files=normal")) return undefined;
    await git("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", base);
    return base;
  } catch (error) {
    throw new WorktreeBaseUpdateError(
      `Could not fast-forward the task worktree to ${baseRef}. ${gitErrorDetail(error)}`, { cause: error }
    );
  }
}
