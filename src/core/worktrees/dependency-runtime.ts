import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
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

export async function resolveNodePath(cwd: string, searchPath = process.env["PATH"] ?? "") {
  for (const file of [".nvmrc", ".node-version"]) {
    const version = await readFile(path.join(cwd, file), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    const pin = version.trim().replace(/^v/, "");
    if (!/^\d+(\.\d+){0,2}$/.test(pin)) continue;
    for (const bin of new Set(searchPath.split(path.delimiter))) {
      if (!path.isAbsolute(bin)) continue;
      const node = path.join(bin, process.platform === "win32" ? "node.exe" : "node");
      const result = await exec(node, ["--version"], { timeout: 3000 }).catch(() => undefined);
      const actual = result?.stdout.trim().replace(/^v/, "");
      if (actual === pin || actual?.startsWith(pin + ".")) return bin;
    }
    throw new Error(`${file} requires Node ${pin}. No matching runtime was found on PATH.`);
  }
  return undefined;
}
