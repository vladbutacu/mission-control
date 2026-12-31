import { spawn, spawnSync, execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readBuild, writeBuild } from "./update-record.mjs";

const windows = process.platform === "win32";
function processRows() {
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,stat="], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" })
    .trim().split("\n").map(line => {
      const [pid, parent, group, state] = line.trim().split(/\s+/);
      return { pid: Number(pid), parent: Number(parent), group: Number(group), state };
    });
}
const terminations = new WeakMap();
function terminateOnce(child) {
  if (!terminations.has(child)) terminations.set(child, terminate(child));
  return terminations.get(child);
}
async function confirmPipeClosure(child) {
  // A reparented compiler can keep the pipes open outside npm's process group.
  for (let round = 0; round < 20; round++) {
    if ([child.stdout, child.stderr].every(stream => !stream || stream.readableEnded)) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}
async function terminate(child) {
  if (!child.pid) return true;
  if (child.exitCode !== null || child.signalCode !== null) {
    // The group can outlive its leader while a compiler holds the output pipes.
    // Never signal the exited leader's PID.
    if (windows) return false;
    try {
      const members = processRows().filter(row => row.group === child.pid && !row.state?.startsWith("Z"));
      if (!members.length || members.some(row => row.pid === child.pid)) return false;
      process.kill(-child.pid, "SIGSTOP");
      process.kill(-child.pid, "SIGKILL");
    } catch { return false; }
    for (let round = 0; round < 50; round++) {
      try {
        if (!processRows().some(row => row.group === child.pid && !row.state?.startsWith("Z"))) return confirmPipeClosure(child);
      } catch { /* bounded retry */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  }
  if (windows) {
    const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10000 });
    return result.status === 0;
  }
  const descendants = new Set([child.pid]);
  let stopped = false;
  try { process.kill(-child.pid, "SIGSTOP"); stopped = true; } catch { /* group may have exited */ }
  try {
    // Freeze each discovered child before taking another snapshot.
    for (let round = 0; round < 8; round++) {
      let found = false;
      for (const { pid, parent } of processRows()) {
        if (!descendants.has(parent) || descendants.has(pid)) continue;
        descendants.add(pid);
        found = true;
        try { process.kill(pid, "SIGSTOP"); } catch { /* already exited */ }
      }
      if (!found) {
        const frozen = processRows().filter(row => descendants.has(row.pid))
          .every(row => /^[TZ]/.test(row.state ?? ""));
        if (frozen) { stopped = true; break; }
      }
      stopped = false;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } catch { stopped = false; }
  for (const pid of [...descendants].reverse()) {
    if (pid === child.pid) continue;
    try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
  }
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
  try { process.kill(child.pid, "SIGKILL"); } catch { /* already exited */ }
  if (!stopped) return false;
  for (let round = 0; round < 50; round++) {
    try {
      const live = processRows().some(row => descendants.has(row.pid) && !row.state?.startsWith("Z"));
      if (!live) return confirmPipeClosure(child);
    } catch { /* bounded retry */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}
function run(command, args, options, timeout, onProgress, onChild) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, { ...options, detached: !windows, stdio: onProgress ? ["ignore", "pipe", "pipe"] : "ignore" });
    } catch { resolve("error"); return; }
    onChild?.(child);
    if (onProgress) {
      let pending = "";
      const consume = chunk => {
        pending = (pending + chunk.toString()).slice(-8192);
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const match = /^> (@journeyapps\/sqlcipher|node-pty)@[^ ]+ (?:install|postinstall|preinstall)$/.exec(line.trim());
          if (match) onProgress(match[1] === "node-pty" ? "terminal_build" : "database_build");
        }
      };
      child.stdout?.on("data", consume);
      child.stderr?.on("data", consume);
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateOnce(child).then(ok => resolve(ok ? "deadline" : "cleanup_failed"), () => resolve("cleanup_failed"));
    }, Math.max(1, timeout));
    child.once("error", () => { clearTimeout(timer); resolve(timedOut ? "deadline" : "error"); });
    child.once("close", async code => {
      clearTimeout(timer);
      if (timedOut) return;
      resolve(code === 0 ? "ok" : "error");
    });
  });
}
// The supervisor owns the build process group and survives loss of the updater.
async function supervise(root, id, token, config) {
  let child;
  let disconnected = false;
  let cleanup;
  let finished = false;
  const settle = state => writeBuild(root, id, token, state);
  const onDisconnect = () => {
    if (finished) return;
    disconnected = true;
    if (child) cleanup = terminateOnce(child);
  };
  process.on("disconnect", onDisconnect);
  settle("waiting");
  process.send?.({ type: "ready" });
  process.once("message", async message => {
    config = message?.config;
    if (message?.type !== "start" || disconnected) {
      settle("done");
      finished = true;
      return;
    }
    settle("running");
    const result = await run("npm", config.args, { env: config.env, shell: windows }, config.timeout,
      progress => { if (process.connected) process.send?.({ type: "progress", progress }); },
      value => { child = value; });
    let clean = result !== "cleanup_failed";
    if (cleanup) {
      try { clean = (await cleanup) && clean; } catch { clean = false; }
    }
    settle(clean ? "done" : "blocked");
    finished = true;
    if (process.connected) process.send?.({ type: "result", result }, () => process.disconnect());
  });
  // An updater can die before sending the start message.
  process.once("disconnect", () => {
    if (disconnected && !child && !finished) {
      settle("done");
      finished = true;
    }
  });
}

function supervisedInstall({ root, id, registerBuild, args, env, timeout, progress }) {
  return new Promise(resolve => {
    const token = randomUUID();
    let registered = false;
    let answered = false;
    const finish = result => { if (!answered) { answered = true; resolve(result); } };
    let supervisor;
    try {
      supervisor = spawn(process.execPath, [fileURLToPath(import.meta.url), "--build-supervisor", root, id, token],
        { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    } catch { finish("error"); return; }
    supervisor.on("message", message => {
      if (message?.type === "ready") {
        try {
          registerBuild(token);
          registered = true;
          supervisor.send({ type: "start" , config: { args, env, timeout } });
        } catch { supervisor.disconnect(); finish("error"); }
      } else if (message?.type === "progress") progress(message.progress);
      else if (message?.type === "result") finish(message.result);
    });
    supervisor.once("error", () => finish(registered ? "cleanup_failed" : "error"));
    supervisor.once("close", () => {
      const state = readBuild(root, id, token)?.state;
      finish(registered && state !== "done" ? "cleanup_failed" : "error");
    });
  });
}

if (process.argv[2] === "--build-supervisor") {
  const [, , , root, id, token] = process.argv;
  // Configuration arrives only after the parent has persisted the build token.
  void supervise(root, id, token, null).catch(() => { process.exitCode = 1; });
}

function validCandidate(prefix, packageName, target) {
  const modules = windows ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules");
  const candidate = path.join(modules, packageName);
  const manifest = JSON.parse(readFileSync(path.join(candidate, "package.json"), "utf8"));
  if (manifest.name !== packageName || manifest.version !== target) throw new Error("invalid_version");
  const entry = path.join(candidate, "dist", "server.js");
  const bin = typeof manifest.bin === "string" ? { [packageName.split("/").pop()]: manifest.bin } : manifest.bin;
  if (!existsSync(entry) || !statSync(entry).isFile() || statSync(entry).size === 0) throw new Error("invalid_entry");
  for (const required of ["scripts/check-node.mjs", "dist/server-main.js", "dist/ui/index.html"]) {
    const file = path.join(candidate, required);
    if (!existsSync(file) || !statSync(file).isFile() || !statSync(file).size) throw new Error("invalid_entry");
  }
  if (!bin || bin["mission-control"] !== "bin/mc.js") throw new Error("invalid_link");
  for (const [name, relative] of Object.entries(bin)) {
    if (!/^[\w-]+$/.test(name) || typeof relative !== "string") throw new Error("invalid_link");
    const file = realpathSync(path.resolve(candidate, relative));
    if (!file.startsWith(realpathSync(candidate) + path.sep) || !statSync(file).isFile() || !statSync(file).size) throw new Error("invalid_link");
    if (!windows) {
      try { accessSync(file, constants.X_OK); } catch { throw new Error("invalid_link"); }
    }
    const link = path.join(prefix, windows ? "" : "bin", name + (windows ? ".cmd" : ""));
    if (windows) {
      if (!readFileSync(link, "utf8").includes(relative.replaceAll("/", "\\"))) throw new Error("invalid_link");
    } else if (realpathSync(link) !== file) throw new Error("invalid_link");
  }
  return { candidate, entry, cli: path.resolve(candidate, bin["mission-control"]) };
}

export async function prepareUpdate({ prefix, packageName, target, deadline, env,
  root = prefix, attemptId = randomUUID(), registerBuild = () => {}, progress = () => {} }) {
  if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(packageName ?? "") ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(target ?? "")) throw Error("invalid_version");
  const npmEnv = { ...env };
  for (const key of Object.keys(npmEnv)) {
    if (/^(harNESS_|MC_UPDATE_|npm_config_prefix$)/i.test(key)) delete npmEnv[key];
  }
  const remaining = () => deadline - Date.now();
  const install = await supervisedInstall({ root, id: attemptId, registerBuild,
    args: ["install", "--global", "--foreground-scripts", "--color=false", "--prefix", prefix, packageName + "@" + target],
    env: npmEnv, timeout: remaining(), progress });
  if (install !== "ok") throw Error(install === "cleanup_failed" ? "cleanup_failed"
    : install === "deadline" ? "install_deadline" : "install_failed");
  return async function validate() {
    let candidate, entry, cli;
    try { ({ candidate, entry, cli } = validCandidate(prefix, packageName, target)); }
    catch (error) { throw Error(["invalid_version", "invalid_entry", "invalid_link"].includes(error.message) ? error.message : "invalid_candidate"); }
    for (const file of [entry, cli, path.join(candidate, "scripts/check-node.mjs"), path.join(candidate, "dist/server-main.js")]) {
      const check = await run(process.execPath, ["--check", file], { env: npmEnv }, Math.min(15000, remaining()));
      if (check === "cleanup_failed") throw Error("cleanup_failed");
      if (check !== "ok") throw Error(remaining() <= 0 ? "install_deadline" : "invalid_entry");
    }
    for (const dependency of ["database", "terminal"]) {
      const probe = `const r = require("node:module").createRequire(process.argv[1]);
        if (process.argv[2] === "database") r("@journeyapps/sqlcipher");
        else {
          const p = r("node-pty").spawn(process.execPath, ["-e", "process.exit(0)"]);
          p.onExit(({exitCode}) => process.exit(exitCode === 0 ? 0 : 1));
        }`;
      const native = await run(process.execPath, ["--input-type=commonjs", "-e", probe, entry, dependency],
        { env: npmEnv }, Math.min(15000, remaining()));
      if (native === "cleanup_failed") throw Error("cleanup_failed");
      if (native !== "ok") throw Error(native === "deadline" && remaining() <= 0
        ? "install_deadline" : dependency + "_failed");
    }
    // Resolve the packaged imports before stopping the service. Syntax checks miss absent chunks.
    const home = path.join(prefix, "verify-home");
    const runtime = await run(process.execPath, [entry, "verify-update"], {
      cwd: candidate,
      env: { PATH: npmEnv.PATH, SystemRoot: npmEnv.SystemRoot, HOME: home, USERPROFILE: home,
        HARNESS_ROOT: path.join(home, "harness"), HARNESS_PACKAGE_ROOT: candidate, PORT: "0" }
    }, Math.min(30000, remaining()));
    if (runtime === "cleanup_failed") throw Error("cleanup_failed");
    if (runtime !== "ok") throw Error(remaining() <= 0 ? "install_deadline" : "invalid_entry");
    return candidate;
  };
}
