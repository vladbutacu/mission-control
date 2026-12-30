#!/usr/bin/env node
// Detached self-updater for @vladbutacu/mission-control.
//
// Spawned (detached, unref'd) by the server just before it exits, then
// reparented to PID 1 when the server goes down. It:
//   1. guards startup and waits for the server process to exit,
//   2. runs `npm install -g <package>@latest`,
//   3. picks a launch root (the freshly installed package on success, else the
//      currently installed one),
//   4. probes native dependencies and records the outcome, then
//   5. releases the guard before relaunching a usable server.
//
// This file is plain ESM (no TypeScript) on purpose: it runs under plain Node
// after the package directory may have been replaced by the install. It is
// copied to a temp file before launch so it is not deleted mid-run.
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync
} from "node:fs";
import path from "node:path";

const env = process.env;
const PKG = env.MC_UPDATE_PACKAGE;
const ORIG_ROOT = env.MC_UPDATE_ORIG_ROOT;
const HARNESS_ROOT = env.MC_UPDATE_HARNESS_ROOT;
const STATUS_FILE = env.MC_UPDATE_STATUS_FILE;
const FROM_VERSION = env.MC_UPDATE_FROM_VERSION ? env.MC_UPDATE_FROM_VERSION : null;
const PARENT_PID = Number(env.MC_UPDATE_PARENT_PID);
const PORT = env.MC_UPDATE_PORT ? env.MC_UPDATE_PORT : "";

const logFile = HARNESS_ROOT ? path.join(HARNESS_ROOT, ".mission-control", "update-relaunch.log") : null;

function log(line) {
  if (!logFile) return;
  try {
    mkdirSync(path.dirname(logFile), { recursive: true });
    const fd = openSync(logFile, "a");
    try {
      writeSync(fd, Buffer.from(`[${new Date().toISOString()}] ${line}\n`, "utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    /* best-effort logging */
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runNpm(args, npmEnv, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn("npm", args, {
      env: npmEnv,
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => {
      stdout += d;
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${String(err)}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function writeStatus(out) {
  if (!STATUS_FILE) return;
  try {
    mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
    writeFileSync(STATUS_FILE, JSON.stringify(out));
  } catch {
    /* status is best-effort */
  }
}

function readVersion(pkgRoot) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

async function waitForParent(pid, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(200);
  }
  return false;
}

function npmUpdateEnv(packageRoot, packageName) {
  const packageDir = packageName.startsWith("@") ? path.dirname(packageRoot) : packageRoot;
  const modulesDir = path.dirname(packageDir);
  const parent = path.dirname(modulesDir);
  const windows = process.platform === "win32";
  if (path.basename(modulesDir) !== "node_modules" ||
      (!windows && path.basename(parent) !== "lib") ||
      path.resolve(modulesDir, packageName) !== path.resolve(packageRoot)) {
    return env;
  }

  const npmEnv = { ...env };
  // npm accepts both cases. Discard inherited overrides before setting the install's prefix.
  for (const key of Object.keys(npmEnv)) {
    if (key.toLowerCase() === "npm_config_prefix") delete npmEnv[key];
  }
  npmEnv.npm_config_prefix = windows ? parent : path.dirname(parent);
  return npmEnv;
}

// A sibling survives npm replacing the entire package. Each process owns only its own marker.
function claimUpdate(root, markers) {
  const directory = path.resolve(root) + ".updating";
  const marker = path.join(directory, String(process.pid));
  if (!mkdirSync(marker, { recursive: true })) utimesSync(marker, new Date(), new Date());
  markers.add(path.join(realpathSync(directory), String(process.pid)));
  for (const owner of readdirSync(directory)) {
    const match = /^(start-)?([1-9]\d*)$/.exec(owner);
    if (!match || Number(match[2]) === process.pid) continue;
    // The parent wait, npm commands and probes have a combined timeout under seven minutes.
    const info = statSync(path.join(directory, owner), { throwIfNoEntry: false });
    if (!info || Date.now() - info.mtimeMs > 600_000) continue;
    try {
      process.kill(Number(match[2]), 0);
    } catch (error) {
      if (error.code === "ESRCH") continue;
      throw error;
    }
    if (match[1]) {
      const message = "Mission Control startup is in progress. Retry the update once startup finishes.";
      log(message);
      writeStatus({ result: "failed", from: FROM_VERSION, to: null, at: new Date().toISOString(), message });
    }
    return false;
  }
  return true;
}

function nativeFailure(root) {
  for (const name of ["@journeyapps/sqlcipher", "node-pty"]) {
    const probe = spawnSync(process.execPath, ["--input-type=commonjs", "-e",
      `const dependency = require("node:module").createRequire(process.argv[1])(process.argv[2]);
       if (process.argv[2] === "node-pty") {
         // Windows defers loading the binding until a terminal is created.
         const terminal = dependency.spawn(process.execPath, ["-e", "process.exit(0)"]);
         process.exitCode = 1;
         terminal.onExit(({ exitCode }) => process.exit(exitCode === 0 ? 0 : 1));
       }`,
      path.join(root, "dist", "server.js"), name
    ], { cwd: root, encoding: "utf8", timeout: 15_000 });
    if (probe.status !== 0) {
      log(`Failed to load ${name}: ${probe.error ?? probe.signal ?? probe.stderr.slice(0, 500)}`);
      return `Could not load ${name}. Reinstall ${PKG} with native build support before opening Mission Control.`;
    }
  }
}

async function main() {
  if (!PKG || !ORIG_ROOT) {
    log("apply-update: missing MC_UPDATE_PACKAGE or MC_UPDATE_ORIG_ROOT; aborting");
    process.exit(0);
  }

  const markers = new Set();
  let launch;
  try {
    launch = await installUpdate(markers);
  } finally {
    for (const marker of markers) {
      try {
        rmdirSync(marker);
      } catch (error) {
        log(`Could not release startup guard: ${error.message}`);
      }
    }
  }
  if (launch) relaunch(launch);
}

async function installUpdate(markers) {
  log(`apply-update start: ${PKG} from ${FROM_VERSION ?? "unknown"}`);
  const npmEnv = npmUpdateEnv(ORIG_ROOT, PKG);
  let candidate;
  let failure;
  try {
    if (!claimUpdate(ORIG_ROOT, markers)) return;
    const root = await runNpm(["root", "-g"], npmEnv, 30_000);
    const npmRoot = root.stdout.trim();
    if (root.code !== 0 || !path.isAbsolute(npmRoot)) throw new Error("npm root -g unavailable");
    candidate = path.join(npmRoot, PKG);
    if (candidate !== path.resolve(ORIG_ROOT) && !claimUpdate(candidate, markers)) {
      return;
    }
  } catch (error) {
    failure = `Could not guard Mission Control startup. Update cancelled. ${error.message}`;
  }

  if (PARENT_PID && !await waitForParent(PARENT_PID, 20_000)) {
    const message = "Mission Control did not exit. Update cancelled.";
    log(message);
    writeStatus({ result: "failed", from: FROM_VERSION, to: null, at: new Date().toISOString(), message });
    return;
  }

  if (!failure) {
    const install = await runNpm(["install", "-g", `${PKG}@latest`], npmEnv, 300_000);
    log(`npm install exit=${install.code}; stderr tail=${install.stderr.slice(-300)}`);
    if (install.code !== 0) {
      failure = `Global install of ${PKG} failed (exit ${install.code}). ${install.stderr.slice(0, 300)}`;
    } else if (!existsSync(path.join(candidate, "dist", "server.js"))) {
      failure = `Installed ${PKG}@latest but the new entry could not be located at ${candidate}.`;
    }
  }

  const launchRoot = failure ? ORIG_ROOT : candidate;
  const entry = path.join(launchRoot, "dist", "server.js");
  const unusable = existsSync(entry) ? nativeFailure(launchRoot) : `No server entry at ${entry}.`;
  const message = [failure, unusable].filter(Boolean).join(" ");
  const at = new Date().toISOString();
  const toVersion = message ? null : readVersion(launchRoot);
  if (message) {
    log(message);
    writeStatus({ result: "failed", from: FROM_VERSION, to: null, at, message });
    if (unusable) return;
  } else {
    writeStatus({ result: "ok", from: FROM_VERSION, to: toVersion, at });
  }
  return { entry, launchRoot, applied: !message, toVersion, at };
}

function relaunch({ entry, launchRoot, applied, toVersion, at }) {
  if (env.MC_LAUNCHD_SERVICE) {
    if (env.MC_UPDATE_MODE === "now") {
      // app open starts the service, waits for readiness and signs the browser back in.
      const opened = spawnSync(process.execPath, [entry, "app", "open"], {
        stdio: "ignore", timeout: 60_000
      });
      if (opened.status === 0) {
        log("Reopened Mission Control through the macOS app.");
        return;
      }
      log(`App open failed (${opened.error ?? opened.signal ?? opened.status}). Trying launchd.`);
    }
    const restart = spawnSync("launchctl", ["kickstart", env.MC_LAUNCHD_SERVICE], {
      encoding: "utf8", timeout: 10_000
    });
    if (restart.status === 0) {
      log("Restarted Mission Control through launchd.");
    } else {
      log(`launchd restart failed: ${restart.error ?? restart.stderr.trim()}`);
      if (applied) {
        writeStatus({
          result: "ok", from: FROM_VERSION, to: toVersion, at,
          message: `Installed ${toVersion ?? ""} but automatic restart failed. Open Mission Control.app to start the new version.`
        });
      }
    }
    return;
  }

  const childEnv = { ...env, HARNESS_PACKAGE_ROOT: launchRoot };
  if (HARNESS_ROOT) childEnv.HARNESS_ROOT = HARNESS_ROOT;
  if (PORT) childEnv.PORT = PORT;

  let stdio = "ignore";
  let logFd = -1;
  if (logFile) {
    try {
      mkdirSync(path.dirname(logFile), { recursive: true });
      logFd = openSync(logFile, "a");
      stdio = ["ignore", logFd, logFd];
    } catch {
      stdio = "ignore";
    }
  }

  try {
    const child = spawn(process.execPath, [entry], { detached: true, stdio, env: childEnv });
    child.unref();
    log(`relaunched ${entry} (pid ${child.pid})`);
  } catch (err) {
    log(`relaunch failed: ${String(err)}`);
    if (applied) {
      writeStatus({
        result: "ok",
        from: FROM_VERSION,
        to: toVersion,
        at: new Date().toISOString(),
        message: `Installed ${toVersion ?? ""} but automatic restart failed. Run "mission-control" to start the new version.`
      });
    }
  } finally {
    if (logFd !== -1) {
      try {
        closeSync(logFd);
      } catch {
        /* ignore */
      }
    }
  }

  process.exit(0);
}

main().catch((err) => {
  log(`apply-update error: ${String(err && err.stack ? err.stack : err)}`);
  process.exit(1);
});
