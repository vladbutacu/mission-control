import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { readJsonFile, writeJsonFile } from "../infra/fs.ts";
import { containedPath } from "../paths/contained.ts";
import { listHooks } from "../review/hooks.ts";
import { dependencyPlan, type DependencyStep } from "./dependency-plan.ts";
import { resolveNodePath, type DependencyRuntime } from "./dependency-runtime.ts";
import { runShell } from "./worktrees.ts";

const exec = promisify(execFile);
const timeout = 5 * 60_000;

async function git(cwd: string, ...args: string[]) {
  return (await exec("git", ["--no-optional-locks", ...args], { cwd, timeout: 15_000 })).stdout.trim();
}

async function exists(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

async function localDirectory(cwd: string, name: string) {
  const dir = containedPath(cwd, name);
  if (!dir) throw new Error(name + " points outside the worktree.");
  const info = await exists(dir);
  if (info && !info.isDirectory()) throw new Error("Expected a local directory at " + name);
  return info ? dir : undefined;
}

async function checkRuntime(cwd: string, step: DependencyStep) {
  const pin = step.inputs.find((name) => name === ".python-version");
  if (!pin) return;
  const expected = (await readFile(path.join(cwd, pin), "utf8")).trim().replace(/^v/, "");
  if (!/^\d+(\.\d+){0,2}$/.test(expected)) return;
  const tool = process.platform === "win32" ? "python" : "python3";
  if (step.commands[0]?.[0] === "uv") return;
  const { output } = await runShell(tool, ["--version"], cwd, undefined, 10_000);
  const actual = output.match(/\d+\.\d+\.\d+/)?.[0];
  if (!actual || (actual !== expected && !actual.startsWith(expected + ".")))
    throw new Error(`${pin} requires ${tool} ${expected}. Found ${actual ?? "no compatible runtime"} on PATH.`);
}

async function install(cwd: string, step: DependencyStep, nodeBin: string | undefined, log: (line: string) => Promise<void>) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...step.env, GIT_TERMINAL_PROMPT: "0", CI: "true" };
  if (nodeBin) env["PATH"] = nodeBin + path.delimiter + env["PATH"];
  delete env["VIRTUAL_ENV"];
  delete env["CONDA_PREFIX"];
  delete env["UV_PROJECT_ENVIRONMENT"];
  for (const [tool, ...args] of step.commands) {
    const command = [tool, ...args].join(" ");
    await log(command);
    const result = await runShell(tool, args, cwd, undefined, timeout, env);
    if (result.exitCode !== 0) {
      const detail = result.output.replace(/(https?:\/\/)[^/\s]+@/g, "$1").trim().slice(-900);
      throw new Error(`${command} failed (exit ${result.exitCode}). ${detail}`);
    }
  }
}

export async function prepareDependencies(cwd: string, log: (line: string) => Promise<void>) {
  if ((await listHooks(cwd)).some((hook) => hook.event === "on_turn_start")) {
    await log("Using the project on_turn_start hook.");
    return;
  }
  if (process.env["HARNESS_EXECUTION_ENV"] !== "container" &&
      (await exists(path.join(cwd, ".devcontainer/devcontainer.json")) || await exists(path.join(cwd, ".devcontainer.json")))) {
    await log("Project uses a dev container. Host dependency installation skipped.");
    return;
  }
  const steps = await dependencyPlan(cwd);
  if (!steps.length) return;
  const runtime: DependencyRuntime = { cwd, bins: [], env: {} };
  const nodeBin = steps.some((step) => step.inputs.includes("package.json")) ? await resolveNodePath(cwd) : undefined;
  if (nodeBin) runtime.bins.push(nodeBin);
  const gitDir = await git(cwd, "rev-parse", "--absolute-git-dir");
  const statePath = path.join(gitDir, "mission-control-dependencies.json");
  const state = await readJsonFile<Record<string, string>>(gitDir, statePath, {});
  for (const step of steps) {
    const key = step.output ?? step.inputs[0]!;
    if (step.output === ".venv") {
      const venv = path.join(cwd, ".venv");
      runtime.env["VIRTUAL_ENV"] = venv;
      runtime.bins.push(path.join(venv, process.platform === "win32" ? "Scripts" : "bin"));
    }
    if (step.output === "vendor/bundle") runtime.env["BUNDLE_PATH"] = path.join(cwd, step.output);
    const dir = step.output && await localDirectory(cwd, step.output);
    if (dir && !state[key]) {
      await log("Preserving existing " + step.output);
      continue;
    }
    const tracked = await git(cwd, "ls-files", "--stage", "--error-unmatch", "--", ...step.inputs);
    const hash = createHash("sha256").update(JSON.stringify([step, tracked, process.platform, process.arch, nodeBin, process.version])).digest("hex");
    if (state[key] === hash && (!step.output || dir)) {
      await log("Reusing dependencies for " + step.inputs[0]);
      continue;
    }
    if (await git(cwd, "status", "--porcelain", "--", ...step.inputs))
      throw new Error("Review uncommitted dependency inputs before setup: " + step.inputs.join(", "));
    await checkRuntime(cwd, step);
    state[key] = "installing";
    await writeJsonFile(gitDir, statePath, state);
    await install(cwd, step, nodeBin, log);
    if (step.output) {
      const installed = await localDirectory(cwd, step.output);
      if (installed && await git(cwd, "status", "--porcelain", "--", step.output)) {
        await writeFile(path.join(installed, ".gitignore"), "*\n", { flag: "wx" });
      }
    }
    if (await git(cwd, "status", "--porcelain", "--", ...step.inputs))
      throw new Error("Dependency preparation modified project inputs. Review " + step.inputs.join(", "));
    state[key] = hash;
    await writeJsonFile(gitDir, statePath, state);
  }
  return runtime;
}
