import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, constants, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { withFileLock, writeJsonFile } from "../../infra/fs.ts";
import { readIsolation } from "./policy.ts";

const exec = promisify(execFile);
export function assertIsolationPin(pin: string | undefined, current: string | undefined) {
  if (pin && pin !== current) throw new Error("The task isolation policy changed. Start a new task after reviewing the policy.");
}

export function safeGitArgs(args: string[]): string[] {
  return ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", ...args];
}

export async function assertSafePush(cwd: string): Promise<void> {
  const { stdout } = await exec("git", safeGitArgs(["remote", "get-url", "--push", "--all", "origin"]), { cwd, timeout: 15_000 });
  if (!stdout.trim().split("\n").every(url => /^(?:https:\/\/[^/]+\/|ssh:\/\/[^/]+\/|[\w.-]+@[\w.-]+:)[^\s]+$/.test(url)))
    throw new Error("Isolated execution requires a remote HTTPS or SSH push destination.");
}

export async function taskIsolation(root: string, projectId: string | undefined, taskId: string) {
  const key = createHash("sha256").update(taskId).digest("hex");
  const file = path.join(root, "data/state/isolation-pins", key + ".json");
  const resolve = async () => {
    const current = await readIsolation(root, projectId);
    const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (raw !== undefined) {
      const pin = JSON.parse(raw);
      if (typeof pin?.digest !== "string" || !/^[a-f0-9]{64}$/.test(pin.digest)) throw Error("Invalid isolation pin.");
      assertIsolationPin(pin.digest, current?.digest);
    } else if (current) await writeJsonFile(root, file, { digest: current.digest });
    return current;
  };
  return projectId ? withFileLock(root, file, resolve) : resolve();
}

/** Git can execute filters and helpers while reading a worktree. Reject executable repository configuration. */
export async function assertSafeGit(cwd: string): Promise<void> {
  const run = async (args: string[]) => (await exec("git", args, {
    cwd, timeout: 15_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  })).stdout;
  const local = await run(["config", "--local", "--no-includes", "--name-only", "--list"]);
  const effective = await run(["config", "--name-only", "--list"]);
  const unsafe = /^(?:filter\.|include(?:if)?\.|core\.(?:sshcommand|gitproxy|worktree|alternaterefscommand|editor|fsmonitor|hookspath)|extensions\.worktreeconfig|diff\.(?:external|.*\.(?:command|textconv))|merge\..*\.driver|gpg\.|commit\.gpgsign|credential\.|url\..*\.(?:insteadof|pushinsteadof)|remote\..*\.(?:uploadpack|receivepack))/i;
  if ([...local.split("\n"), ...effective.split("\n")].some(key => unsafe.test(key)))
    throw new Error("Isolated execution cannot use Git configuration that may execute host commands.");
  const hooks = (await exec("git", ["rev-parse", "--path-format=absolute", "--git-path", "hooks"],
    { cwd, timeout: 15_000 })).stdout.trim();
  const entries = await readdir(hooks).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries.filter(name => !name.endsWith(".sample"))) {
    if (await access(path.join(hooks, entry), constants.X_OK).then(() => true).catch(() => false))
      throw new Error("Isolated execution cannot use executable host Git hooks.");
  }
}
