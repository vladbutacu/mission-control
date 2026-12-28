import { spawn } from "node:child_process";
import { accessSync, appendFileSync, constants, existsSync, readFileSync, realpathSync, statSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const systemPath = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const agentCommands = ["claude", "codex", "cursor-agent", "freehand", "grok", "kiro-cli", "opencode", "pi", "vibe"];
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

function npmArgs([mode = "check", ...args]) {
  if (mode === "unit" && !args.length) return ["run", "test"];
  if (mode === "integration" && args.length === 1 && /^[1-9]\d?\/[1-9]\d?$/.test(args[0])) {
    const [index, count] = args[0].split("/").map(Number);
    if (index <= count) return ["run", "test:integration", "--", "--shard=" + args[0]];
  }
  if (gates.has(mode) && !args.length) return ["run", gates.get(mode)];
  const related = mode === "related";
  if (!related && mode !== "focus") return;
  const filter = related ? -1 : args.indexOf("-t");
  if (filter !== -1 && (filter !== args.length - 2 || !args.at(-1).trim() || /^-|[\r\n]/.test(args.at(-1)))) return;
  const paths = filter === -1 ? args : args.slice(0, filter);
  if (!paths.length) return;
  const pattern = related ? /^src\/(?:[\w-]+\/)*[\w-][\w.-]*\.tsx?$/ : /^tests\/(?:[\w-]+\/)*[\w-][\w.-]*\.test\.tsx?$/;
  for (const path of paths) {
    if (!pattern.test(path)) return;
    const file = resolve(projectRoot, path);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file) return;
  }
  return ["run", related ? "test:related" : "test", "--", ...args];
}

async function execute(args, env, marker) {
  const directory = mkdtempSync("/tmp/mission-control-gate-log-");
  const log = join(directory, "output.log");
  writeFileSync(log, "", { mode: 0o600 });
  const focus = args[1] === "test:related" || (args[1] === "test" && args.length > 2);
  const report = join(env.TMPDIR, "vitest.json");
  if (focus) args.push("--reporter=default", "--reporter=json", `--outputFile.json=${report}`);
  const child = spawn("npm", args, { cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  for (const stream of ["stdout", "stderr"]) {
    child[stream].on("data", chunk => appendFileSync(log, chunk));
    child[stream].pipe(process[stream], { end: false });
  }
  let failure;
  function stop(reason) {
    failure = reason;
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
  const timer = setTimeout(() => stop("Gate timed out."), 15 * 60 * 1000);
  const interrupt = () => stop("Gate interrupted.");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  child.on("error", error => { failure = error.message; });
  const status = await new Promise(done => child.once("close", code => done(code ?? 1)));
  clearTimeout(timer);
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  if (focus && !status && !failure) {
    try {
      const results = JSON.parse(readFileSync(report, "utf8"));
      if (!(results.numPassedTests > 0)) failure = "No focused tests ran.";
    } catch {
      failure = "Missing or invalid Vitest report.";
    }
  }
  if (existsSync(marker)) failure = "Blocked security command.";
  if (!status && !failure) {
    rmSync(directory, { recursive: true });
    return 0;
  }
  const code = status || 1;
  if (failure) console.error(failure);
  appendFileSync(log, `\n${failure ?? ""}\nexit status: ${code}\n`);
  console.error(`Failure log: ${log}`);
  return code;
}

async function run(args) {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("The isolated gate supports macOS and Linux.");
  }

  const npm = executableOnPath("npm", (process.env.PATH ?? "").split(delimiter));
  if (!npm) throw new Error("npm was not found on the caller's PATH.");

  const temporary = mkdtempSync(join("/tmp", "mission-control-isolated-gate-"));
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

    if (executableOnPath("security", npmBinDirectories(projectRoot))) {
      throw new Error("Local security executable would shadow the gate guard.");
    }
    const marker = join(temporary, "blocked");
    writeFileSync(join(bin, "security"), `#!/bin/sh
: > "${marker}"
exit 1
`, { mode: 0o700 });
    const home = join(temporary, "home");
    const temp = join(temporary, "tmp");
    const harness = join(temporary, "harness");
    for (const path of [home, temp, harness]) mkdirSync(path);
    return await execute(args, {
      CI: "1",
      npm_config_offline: "true",
      npm_config_update_notifier: "false",
      HOME: home,
      TMPDIR: temp,
      TEMP: temp,
      TMP: temp,
      LANG: "en_US.UTF-8",
      PATH: isolatedPath.join(delimiter),
      SHELL: shellPath,
      npm_config_script_shell: shellPath,
      HARNESS_ROOT: harness
    }, marker);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

try {
  const args = npmArgs(process.argv.slice(2));
  if (!args) {
    console.error("Usage: node .agents/skills/isolated-test-gate/scripts/run.mjs [check|integration [index/count]|unit|related src/path.ts ...|focus tests/path.test.ts ... [-t name]]");
    process.exitCode = 2;
  } else {
    process.exitCode = await run(args);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
