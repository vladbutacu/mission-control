import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { assertSafeGit, safeGitArgs } from "./boundary.ts";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isolatedDockerArgs, isolationCapability, type IsolationPolicy } from "./policy.ts";

const exec = promisify(execFile);

async function localSocket(): Promise<string> {
  for (const socket of ["/var/run/docker.sock", path.join(os.homedir(), ".docker/run/docker.sock")]) {
    try { await access(socket); return "unix://" + socket; } catch { /* try next local socket */ }
  }
  throw new Error("A local Docker socket is required for isolated execution.");
}

/** Give the container its own Git metadata. Linked worktrees otherwise expose the host Git directory. */
export async function prepareIsolation(policy: IsolationPolicy, cwd: string, command: string[], modelEnv: Record<string, string>, signal?: AbortSignal, readOnly = false) {
  signal?.throwIfAborted();
  if (!isolationCapability(process.platform, "headless") || !process.getuid || process.getuid() === 0)
    throw new Error("Isolation requires a non-root Linux or macOS operator.");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(command[0] ?? ""))
    throw new Error("The agent must be installed by name in the container image.");
  if (Object.keys(modelEnv).some(key => !policy.credentialNames.includes(key)))
    throw new Error("The model configuration contains environment variables outside the approved credential list.");
  const credentials: Record<string, string> = {};
  for (const key of policy.credentialNames) {
    const value = modelEnv[key] ?? process.env[key];
    if (!value) throw new Error("Missing approved credential: " + key);
    credentials[key] = value;
  }
  const workspace = await realpath(cwd);
  await assertSafeGit(workspace);
  const git = await lstat(path.join(workspace, ".git"));
  if (!git.isFile() && !git.isDirectory()) throw new Error("A Git worktree is required.");
  const socket = await localSocket();
  const dockerEnv = { PATH: process.env["PATH"] ?? "", HOME: os.homedir(), ...credentials };
  const info = await exec("docker", ["--host", socket, "info", "--format",
    '{"os":{{json .OSType}},"memory":{{json .MemoryLimit}},"cpu":{{json .CPUCfsQuota}},"pids":{{json .PidsLimit}}}'],
  { env: dockerEnv, timeout: 15_000, ...(signal && { signal }) }).then(result => JSON.parse(result.stdout) as Record<string, unknown>)
    .catch(() => { throw new Error("Cannot verify the local Docker engine capabilities."); });
  if (info["os"] !== "linux" || info["memory"] !== true || info["cpu"] !== true || info["pids"] !== true)
    throw new Error("The Docker engine cannot enforce the requested resource limits.");
  const temp = await mkdtemp(path.join(os.tmpdir(), "mc-isolation-"));
  const name = "mc-" + randomUUID();
  const cleanup = async () => {
    await exec("docker", ["--host", socket, "rm", "--force", name], { env: dockerEnv, timeout: 15_000 }).catch(() => undefined);
    await rm(temp, { recursive: true, force: true });
  };
  try {
    const repo = path.join(temp, "repo");
    const gitEnv = { PATH: process.env["PATH"] ?? "", HOME: os.homedir(), GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
    const runGit = (args: string[]) => exec("git", safeGitArgs(args),
      { env: gitEnv, timeout: 120_000, maxBuffer: 1024 * 1024, ...(signal && { signal }) });
    const revision = (await runGit(["-C", workspace, "rev-parse", "HEAD"])).stdout.trim();
    if (!/^[a-f0-9]{40,64}$/.test(revision)) throw new Error("Cannot identify the workspace revision.");
    const branch = await runGit(["-C", workspace, "symbolic-ref", "-q", "HEAD"]).then(result => result.stdout.trim()).catch(() => "");
    await runGit(["clone", "--no-local", "--no-checkout", "--", workspace, repo]);
    await runGit(["-C", repo, "update-ref", "--no-deref", "HEAD", revision]);
    if (branch.startsWith("refs/heads/")) {
      await runGit(["-C", repo, "update-ref", branch, revision]);
      await runGit(["-C", repo, "symbolic-ref", "HEAD", branch]);
    }
    const gitDir = path.join(repo, ".git");
    await runGit(["-C", repo, "read-tree", "HEAD"]);
    // The host commits workspace files after validation. Private Git changes cannot be published.
    const fingerprint = async () => {
      const files = ["HEAD", "index", "packed-refs", ...(branch.startsWith("refs/heads/") ? [branch] : [])];
      const hash = createHash("sha256");
      for (const file of files) {
        const target = path.join(gitDir, file);
        const stat = await lstat(target).catch(() => undefined);
        if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error("Private Git metadata changed.");
        hash.update(file).update(stat ? await readFile(target) : "missing");
      }
      return hash.digest("hex");
    };
    const initial = await fingerprint();
    const verify = async () => {
      if (await fingerprint() !== initial) throw new Error("The agent changed private Git metadata. Leave edits unstaged for Mission Control to commit.");
    };
    const gitFile = git.isFile() ? path.join(temp, "gitfile") : undefined;
    if (gitFile) await writeFile(gitFile, "gitdir: /mc-git\n");
    const args = isolatedDockerArgs(policy, name, workspace, gitDir, [command[0]!], gitFile, readOnly);
    args.push(...command.slice(1));
    // Docker runs with the operator's uid to permit writes to the worktree and private Git directory.
    args.splice(args.indexOf("--user=65534:65534"), 1, "--user=" + process.getuid() + ":" + (process.getgid?.() ?? 65534));
    return { command: "docker", args: ["--host", socket, ...args], env: dockerEnv, cleanup, verify };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Run a check without credentials or network. The Docker client is bounded and the container is removed on exit. */
export async function runIsolatedCheck(policy: IsolationPolicy, cwd: string, command: string[], timeoutMs: number,
  relativeDir = "", onChunk?: (chunk: string) => void, signal?: AbortSignal): Promise<{ exitCode: number; output: string; timedOut?: boolean }> {
  signal?.throwIfAborted();
  const restricted: IsolationPolicy = { ...policy, credentialNames: [], network: "none" };
  if (relativeDir && (path.isAbsolute(relativeDir) || relativeDir.split(/[\\/]/).includes("..")))
    throw new Error("Check directory must stay inside the workspace.");
  if (relativeDir) {
    const root = await realpath(cwd);
    const resolved = await realpath(path.join(root, relativeDir));
    const relative = path.relative(root, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Check directory escapes the workspace.");
  }
  const prepared = await prepareIsolation(restricted, cwd, command, {}, signal);
  const args = [...prepared.args];
  if (relativeDir) args.splice(args.indexOf("--workdir=/workspace"), 1, "--workdir=/workspace/" + relativeDir);
  try {
    signal?.throwIfAborted();
    // Docker forwards SIGTERM to PID 1, which can ignore it. Stop the client so cleanup can remove the container.
    const result = await exec(prepared.command, args, { env: prepared.env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
      ...(signal && { signal }) })
      .then(({ stdout, stderr }) => ({ exitCode: 0, output: stdout + stderr }))
      .catch((error: NodeJS.ErrnoException & { code?: number | string; stdout?: string; stderr?: string; killed?: boolean; signal?: string }) => ({
        exitCode: typeof error.code === "number" ? error.code : 1,
        output: (error.stdout ?? "") + (error.stderr ?? "") + (error.killed ? "\nCheck stopped." : ""),
        timedOut: error.killed === true && error.signal === "SIGKILL"
      }));
    signal?.throwIfAborted();
    if (result.output) onChunk?.(result.output);
    return result;
  } finally { await prepared.cleanup(); }
}
