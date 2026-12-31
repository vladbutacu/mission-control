import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, lstat, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import type { DependencyStep } from "./dependency-plan.ts";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface DependencyRuntime {
  cwd: string;
  bins: string[];
  env: Record<string, string>;
}

export const dependencyRuntime = new AsyncLocalStorage<DependencyRuntime | undefined>();

export function dependencyEnvironment(cwd: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const runtime = dependencyRuntime.getStore();
  if (!runtime || runtime.cwd !== cwd) return base;
  const env = { ...base, ...runtime.env };
  if (runtime.bins.length) env["PATH"] = [...runtime.bins, base["PATH"]].join(path.delimiter);
  return env;
}

interface Requirement {
  tool: string;
  pin?: string;
  file?: string;
}

async function requirements(cwd: string, steps: DependencyStep[]) {
  const required = new Map<string, Requirement>();
  for (const step of steps) {
    for (const file of step.inputs.filter(input => [".nvmrc", ".node-version", ".python-version"].includes(input))) {
      const pin = (await readFile(path.join(cwd, file), "utf8")).trim().replace(/^v/, "");
      const tool = file !== ".python-version" ? "node" : process.platform === "win32" ? "python" : "python3";
      if (!/^\d+(\.\d+){0,2}$/.test(pin)) continue;
      const previous = required.get(tool);
      if (previous?.pin) {
        if (matches(previous.pin, pin)) continue;
        if (!matches(pin, previous.pin)) throw new Error("Conflicting pins in " + previous.file + " and " + file);
      }
      required.set(tool, { tool, pin, file });
    }
  }
  for (const step of steps) {
    if (step.inputs.includes("package.json")) {
      const manager = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8")).packageManager;
      const tool = step.commands[0]?.[0];
      if (tool !== "bun" && !required.has("node")) required.set("node", { tool: "node" });
      const pin = typeof manager === "string" ? manager.match(/@(\d+\.\d+\.\d+)(?:\+.*)?$/)?.[1] : undefined;
      if (tool && pin) required.set(tool, { tool, pin, file: "package.json" });
    }
    for (const [tool] of step.commands) {
      if (tool.startsWith(".venv/")) continue;
      if (["mvn", "./mvnw", "gradle", "./gradlew"].includes(tool)) required.set("java", { tool: "java" });
      if (!required.has(tool)) required.set(tool, { tool });
    }
  }
  return required.values();
}

function matches(actual: string | undefined, pin: string) {
  return actual === pin || actual?.startsWith(pin + ".");
}

async function installedBins(home: string, tool: string) {
  const node = ["node", "npm", "pnpm", "yarn"].includes(tool);
  const family = node ? "node" : tool === "python3" ? "python" : tool === "bundle" ? "ruby" : tool;
  const roots = [".local/share/mise/installs/" + family, ".asdf/installs/" + (node ? "nodejs" : family)];
  if (node) roots.push(".local/share/fnm/node-versions", "Library/Application Support/fnm/node-versions", ".nvm/versions/node");
  if (family === "python") roots.push(".pyenv/versions", ".local/share/uv/python");
  if (family === "ruby") roots.push(".rbenv/versions");
  const bins = [".local/bin", ".cargo/bin", ".bun/bin", "go/bin"].map(dir => path.join(home, dir));
  for (const root of roots) {
    const dir = path.join(home, root);
    const versions = await readdir(dir).catch(() => []);
    for (const version of versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
      bins.push(path.join(dir, version, root.endsWith("/node-versions") ? "installation/bin" : "bin"));
    }
  }
  return bins;
}

function executable(bin: string, tool: string) {
  return path.join(bin, process.platform === "win32" ? tool + ".exe" : tool);
}

async function probe(bin: string, tool: string, searchPath: string, cwd: string) {
  try {
    const result = await exec(executable(bin, tool), [tool === "go" ? "version" : tool === "java" ? "-version" : "--version"], {
      cwd, timeout: 3000, maxBuffer: 16384,
      env: { ...process.env, PATH: searchPath, COREPACK_ENABLE_NETWORK: "0", GOTOOLCHAIN: "local", RUSTUP_AUTO_INSTALL: "0" }
    });
    return (result.stdout || result.stderr).trim().split("\n")[0];
  } catch {
    return undefined;
  }
}

function withTool(bins: string[], selected: Map<string, string>, tool: string, bin: string) {
  const first = bins.find(dir => existsSync(executable(dir, tool)));
  if (first === bin) return bins;
  const next = bins.filter(dir => dir !== bin);
  next.splice(first ? next.indexOf(first) : next.length, 0, bin);
  for (const [name, expected] of selected) {
    if (next.find(dir => existsSync(executable(dir, name))) !== expected) return;
  }
  return next;
}

export async function resolveDependencyTools(
  cwd: string, steps: DependencyStep[], searchPath = process.env["PATH"] ?? "", home = homedir()
) {
  const paths = searchPath.split(path.delimiter).filter(bin => path.isAbsolute(bin));
  let bins: string[] = [];
  const selected = new Map<string, string>();
  const versions: Record<string, string> = {};
  const failures: string[] = [];
  for (const { tool, file, pin } of await requirements(cwd, steps)) {
    if (tool.startsWith("./")) {
      const wrapper = path.join(cwd, tool);
      if (!(await lstat(wrapper).catch(() => undefined))?.isFile() ||
          !await access(wrapper, constants.X_OK).then(() => true, () => false)) failures.push(tool);
      continue;
    }
    const candidates = new Set([...bins, ...paths, ...await installedBins(home, tool)]);
    for (const bin of candidates) {
      if (!existsSync(executable(bin, tool))) continue;
      const next = withTool(bins, selected, tool, bin);
      if (!next) continue;
      const version = await probe(bin, tool, [...next, ...paths].join(path.delimiter), cwd);
      if (!version) continue;
      const actual = version.match(/\d+(?:\.\d+){0,2}/)?.[0];
      if (pin && !matches(actual, pin)) continue;
      if (pin && file === ".python-version") {
        const venv = path.join(cwd, ".venv");
        if ((await lstat(venv).catch(() => undefined))?.isDirectory()) {
          const dir = path.join(venv, process.platform === "win32" ? "Scripts" : "bin");
          const existing = await probe(dir, tool, searchPath, cwd);
          if (!matches(existing?.match(/\d+(?:\.\d+){0,2}/)?.[0], pin)) failures.push(".venv requires " + tool + " " + pin);
        }
      }
      versions[tool] = version;
      selected.set(tool, bin);
      bins = next;
      break;
    }
    if (!versions[tool]) failures.push(file ? file + " requires " + tool + " " + pin : tool);
  }
  if (failures.length) throw new Error("Missing or unusable project tools: " + failures.join(", ") + ".");
  return { bins, versions };
}
