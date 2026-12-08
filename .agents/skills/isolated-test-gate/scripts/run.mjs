import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const systemPath = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const agentCommands = ["claude", "codex", "cursor-agent", "freehand", "grok", "kiro-cli", "opencode", "vibe"];
const gates = new Map([["check", "check"], ["integration", "test:integration"]]);
const shell = `#!/bin/sh
if [ "$1" = "-lc" ]; then
  shift
  set -- -c "$@"
fi
exec /bin/bash --noprofile --norc "$@"
`;

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function executableOnPath(name, directories) {
  return directories.filter(Boolean).map((dir) => resolve(dir, name)).find(isExecutable);
}

function npmBinDirectories(directory) {
  const dirs = [];
  for (let current = resolve(directory); ; current = dirname(current)) {
    dirs.push(join(current, "node_modules", ".bin"));
    if (dirname(current) === current) return dirs;
  }
}

function run(gate) {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("The isolated gate supports macOS and Linux.");
  }

  const npm = executableOnPath("npm", (process.env.PATH ?? "").split(delimiter));
  if (!npm) throw new Error("npm was not found on the caller's PATH.");

  const temporary = mkdtempSync(join(tmpdir(), "mission-control-isolated-gate-"));
  try {
    const bin = join(temporary, "bin");
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "node"));
    symlinkSync(npm, join(bin, "npm"));
    const shellPath = join(temporary, "shell");
    writeFileSync(shellPath, shell, { mode: 0o700 });
    const isolatedPath = [bin, ...systemPath];
    const lookupPaths = [...npmBinDirectories(projectRoot), ...isolatedPath];
    const exposed = agentCommands.filter((command) => executableOnPath(command, lookupPaths));
    if (exposed.length) throw new Error(`Agent CLI remains visible: ${exposed.join(", ")}`);

    const env = {
      ...process.env,
      PATH: isolatedPath.join(delimiter),
      SHELL: shellPath,
      npm_config_script_shell: shellPath,
      HARNESS_ROOT: join(temporary, "harness")
    };
    for (const key of ["BASH_ENV", "ENV", "HARNESS_PACKAGE_ROOT", ...Object.keys(env).filter((name) => name.startsWith("BASH_FUNC_"))]) {
      delete env[key];
    }
    const result = spawnSync(join(bin, "npm"), ["run", gate], {
      cwd: projectRoot,
      env,
      stdio: "inherit",
      timeout: 15 * 60 * 1000
    });
    if (result.error) throw new Error(`Could not run npm run ${gate}: ${result.error.message}`);
    if (result.signal) throw new Error(`npm run ${gate} stopped on ${result.signal}.`);
    return result.status ?? 1;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const gate = gates.get(args[0] ?? "check");
if (!gate || args.length > 1) {
  console.error("Usage: node .agents/skills/isolated-test-gate/scripts/run.mjs [check|integration]");
  process.exitCode = 2;
} else {
  try {
    process.exitCode = run(gate);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
