import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

// The candidate index can hide edits. Materialize committed objects in a private checkout.
export async function verifyCheckout<T>(source: string, revision: string, tree: string,
  run: (cwd: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const temp = await mkdtemp(join(tmpdir(), "mc-verification-"));
  const cwd = join(temp, "checkout");
  const env = { PATH: process.env["PATH"], HOME: temp, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  const git = (...args: string[]) => exec("git", ["-c", "core.hooksPath=" + join(temp, "no-hooks"), ...args],
    { cwd: temp, env, timeout: 120000, ...(signal && { signal }) });
  try {
    await git("clone", "--no-local", "--no-checkout", "--", source, cwd);
    await git("-C", cwd, "checkout", "--detach", revision);
    if ((await git("-C", cwd, "rev-parse", "HEAD^{tree}")).stdout.trim() !== tree) throw Error("Verification tree changed.");
    return await run(cwd);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

// Load the approved module outside workspace resolution. Candidate code must run in a separate process.
export function protectedCommand(script: string) {
  const moduleUrl = "data:text/javascript;base64," + Buffer.from(script).toString("base64");
  return ["--input-type=module", "-e", `
    import { registerHooks, isBuiltin } from "node:module";
    const policy = ${JSON.stringify(moduleUrl)};
    registerHooks({ resolve(specifier, context, next) {
      if (specifier !== policy && !isBuiltin(specifier)) throw Error("Only built-in imports are available in protected checks.");
      return next(specifier, context);
    } });
    await import(policy);
  `];
}
