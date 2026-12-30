import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, cp, mkdir, mkdtemp, readFile, readlink, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { updateStatusPath } from "../src/core/system/update.ts";

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, "..", "scripts", "apply-update.mjs");
const PKG = "@vladbutacu/mission-control";
const windows = process.platform === "win32";
const modulesPath = windows ? "node_modules" : "lib/node_modules";
const launcherPath = windows ? "mission-control.cmd" : "bin/mission-control";

// Fake npm uses the configured prefix and refuses to replace another package's bin.
const FAKE_NPM = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const a = process.argv.slice(2);
const prefix = process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX || process.env.MC_FAKE_PREFIX;
const modules = path.join(prefix, "${modulesPath}");
if (a[0] === "root" && a.includes("-g")) {
  process.stdout.write(modules);
  process.exit(0);
}
if (a[0] === "install") {
  if (process.env.MC_TEST_START) {
    const attempt = require("node:child_process").spawnSync(process.execPath, [process.env.MC_TEST_START, "app", "open"], { encoding: "utf8" });
    fs.writeFileSync(process.env.MC_TEST_RESULT, JSON.stringify({ status: attempt.status, stderr: attempt.stderr }));
  }
  const launcher = path.join(prefix, "${launcherPath}");
  const target = fs.existsSync(launcher)
    ? process.platform === "win32" ? fs.readFileSync(launcher, "utf8") : fs.readlinkSync(launcher)
    : "";
  if (target.includes("@omniforge")) {
    console.error("npm error code EEXIST\\nnpm error path " + launcher);
    process.exit(1);
  }
  if (process.env.MC_FAKE_VERSION) {
    const root = path.join(modules, "${PKG}");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: process.env.MC_FAKE_VERSION }));
  }
  process.exit(Number(process.env.MC_FAKE_INSTALL_EXIT ?? "0"));
}
process.exit(0);
`;

interface UpdaterStatus {
  result: "ok" | "failed";
  from?: string | null;
  to?: string | null;
  at?: string;
  message?: string;
}

async function readStatus(file: string): Promise<UpdaterStatus | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as UpdaterStatus;
  } catch {
    return null;
  }
}

describe("apply-update.mjs detached updater", () => {
  let workspace: string;
  let origRoot: string;
  let harnessRoot: string;
  let prefix: string;
  let binDir: string;
  let statusFile: string;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "mc-apply-update-"));
    origRoot = path.join(workspace, "orig");
    harnessRoot = path.join(workspace, "harness");
    prefix = path.join(workspace, "prefix");
    binDir = path.join(workspace, "bin");
    await mkdir(path.join(origRoot, "dist"), { recursive: true });
    // The updater relaunches <launchRoot>/dist/server.js detached; keep it a
    // no-op so that child exits immediately rather than starting a real server.
    await writeFile(path.join(origRoot, "dist", "server.js"), "process.exit(0)\n");
    await nativeFixtures(origRoot);
    await ensureHarnessRepository(harnessRoot);
    await mkdir(prefix, { recursive: true });
    await mkdir(binDir, { recursive: true });
    if (windows) {
      await writeFile(path.join(binDir, "fake-npm.cjs"), FAKE_NPM);
      await writeFile(path.join(binDir, "npm.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0fake-npm.cjs" %*\r\n`);
    } else {
      await writeFile(path.join(binDir, "npm"), FAKE_NPM);
      await chmod(path.join(binDir, "npm"), 0o755);
    }
    statusFile = updateStatusPath(harnessRoot);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  async function nativeFixtures(root: string, broken?: string) {
    for (const name of ["@journeyapps/sqlcipher", "node-pty"]) {
      const dir = path.join(root, "node_modules", name);
      await mkdir(dir, { recursive: true });
      const fixture = name === "node-pty"
        ? 'exports.spawn = () => ({ onExit: cb => cb({ exitCode: 0 }) });'
        : "module.exports = {};";
      const failure = name === "node-pty"
        ? 'exports.spawn = () => { throw Error("binding unavailable"); };'
        : 'throw Error("binding unavailable");';
      await writeFile(path.join(dir, "index.js"), name === broken ? failure : fixture);
    }
  }

  async function runUpdater(opts: {
    installExit: number;
    withCandidate?: boolean;
    env?: NodeJS.ProcessEnv;
    entry?: string;
    broken?: string;
  }): Promise<void> {
    if (opts.withCandidate) {
      const candidate = path.join(prefix, modulesPath, PKG);
      await nativeFixtures(candidate, opts.broken);
      await mkdir(path.join(candidate, "dist"), { recursive: true });
      await writeFile(path.join(candidate, "dist", "server.js"), opts.entry ?? "process.exit(0)\n");
      await writeFile(path.join(candidate, "package.json"), JSON.stringify({ version: "9.9.9" }));
    }
    // MC_UPDATE_PARENT_PID is deliberately omitted: Number(undefined) is NaN,
    // so the parent-wait is skipped and the updater proceeds immediately.
    const env: NodeJS.ProcessEnv = {
      PATH: `${binDir}${path.delimiter}${process.env["PATH"] ?? ""}`,
      SystemRoot: process.env["SystemRoot"],
      MC_UPDATE_PACKAGE: PKG,
      MC_UPDATE_ORIG_ROOT: origRoot,
      MC_UPDATE_HARNESS_ROOT: harnessRoot,
      MC_UPDATE_STATUS_FILE: statusFile,
      MC_UPDATE_FROM_VERSION: "0.0.1",
      MC_FAKE_PREFIX: prefix,
      MC_FAKE_INSTALL_EXIT: String(opts.installExit),
      ...opts.env
    };
    await run(process.execPath, [SCRIPT], { cwd: workspace, env, timeout: 15_000 });
  }

  it("records ok with the resolved version when the new entry is present", async () => {
    await runUpdater({ installExit: 0, withCandidate: true });
    const status = await readStatus(statusFile);
    expect(status).toMatchObject({ result: "ok", from: "0.0.1", to: "9.9.9" });
  });

  it.each(["@journeyapps/sqlcipher", "node-pty"])("rejects a broken %s before reporting success or restarting", async broken => {
    await runUpdater({ installExit: 0, withCandidate: true, broken,
      env: { MC_UPDATE_ORIG_ROOT: path.join(prefix, modulesPath, PKG) } });
    const status = await readStatus(statusFile);
    expect(status).toMatchObject({ result: "failed", to: null });
    expect(status?.message).toContain(broken);
    const log = await readFile(path.join(harnessRoot, ".mission-control", "update-relaunch.log"), "utf8");
    expect(log).not.toContain("relaunched ");
  });

  it("restores the original app if the global install cannot be guarded", async () => {
    const target = path.join(prefix, modulesPath, PKG);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target + ".updating", "occupied");
    await runUpdater({ installExit: 0, withCandidate: true });
    expect(await readStatus(statusFile)).toMatchObject({ result: "failed", message: expect.stringMatching(/guard/i) });
    const log = await readFile(path.join(harnessRoot, ".mission-control", "update-relaunch.log"), "utf8");
    expect(log).toContain(`relaunched ${path.join(origRoot, "dist", "server.js")}`);
    expect(log).not.toContain("npm install exit=");
  });

  async function buildLauncher() {
    for (const entry of ["server/index", "mcp/mission-control-server", "core/baseline/review-worker",
      "assistant/service/advisory-worker", "assistant/service/supervisor"]) {
      const file = path.join(origRoot, "src", entry + ".ts");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, 'console.log("server imported")');
    }
    await writeFile(path.join(origRoot, "package.json"), '{"type":"module"}');
    await run(process.execPath, [path.resolve(HERE, "../scripts/build-server.mjs")], { cwd: origRoot });
    return path.join(origRoot, "dist", "server.js");
  }

  it("does not install over a startup already importing the server", async () => {
    const entry = await buildLauncher();
    await writeFile(path.join(origRoot, "dist/server-main.js"),
      'console.log("importing"); await new Promise(resolve => process.stdin.once("data", resolve));');
    const child = spawn(process.execPath, [entry]);
    const closed = once(child, "close");
    try {
      await once(child.stdout, "data");
      await runUpdater({ installExit: 0, withCandidate: true });
      expect(await readStatus(statusFile)).toMatchObject({ result: "failed", message: expect.stringMatching(/startup/i) });
      const log = await readFile(path.join(harnessRoot, ".mission-control", "update-relaunch.log"), "utf8");
      expect(log).not.toContain("npm install exit=");
    } finally {
      child.stdin.end("finish");
      await closed;
    }
  });

  it("ignores an expired updater marker even if its PID has been reused", async () => {
    const entry = await buildLauncher();
    const marker = path.join(origRoot + ".updating", String(process.pid));
    await mkdir(marker, { recursive: true });
    await utimes(marker, new Date(0), new Date(0));
    expect((await run(process.execPath, [entry])).stdout).toContain("server imported");
    await runUpdater({ installExit: 0, withCandidate: true });
    expect(await readStatus(statusFile)).toMatchObject({ result: "ok" });
  });

  it.each(["original", "global"])("blocks the %s compiled entry during install and releases it after failure", async location => {
    await buildLauncher();
    const target = location === "original" ? origRoot : path.join(prefix, modulesPath, PKG);
    if (target !== origRoot) {
      await cp(path.join(origRoot, "dist"), path.join(target, "dist"), { recursive: true });
      await writeFile(path.join(target, "package.json"), '{"type":"module"}');
    }
    const entry = path.join(target, "dist", "server.js");
    const result = path.join(workspace, "attempt.json");
    await runUpdater({ installExit: 1, env: { MC_TEST_START: entry, MC_TEST_RESULT: result } });
    const attempt = JSON.parse(await readFile(result, "utf8"));
    expect(attempt.status).toBe(1);
    expect(attempt.stderr).toMatch(/update in progress/i);
    expect((await run(process.execPath, [entry])).stdout).toContain("server imported");
  });

  it("updates the running global install when another npm prefix has a conflicting launcher", async () => {
    const installedRoot = path.join(workspace, "active prefix", modulesPath, PKG);
    await mkdir(path.join(installedRoot, "dist"), { recursive: true });
    await writeFile(path.join(installedRoot, "dist", "server.js"), "process.exit(0)\n");
    await nativeFixtures(installedRoot);
    const manifest = path.join(installedRoot, "package.json");
    await writeFile(manifest, JSON.stringify({ version: "0.0.1" }));

    const legacyEntry = path.join(prefix, modulesPath, "@omniforge", "mission-control", "bin", "mc.js");
    const legacyLauncher = path.join(prefix, launcherPath);
    await mkdir(path.dirname(legacyEntry), { recursive: true });
    await writeFile(legacyEntry, "");
    await mkdir(path.dirname(legacyLauncher), { recursive: true });
    if (windows) await writeFile(legacyLauncher, `@"node" "${legacyEntry}" %*\r\n`);
    else await symlink(legacyEntry, legacyLauncher);
    const readLauncher = () => windows ? readFile(legacyLauncher, "utf8") : readlink(legacyLauncher);
    const originalLauncher = await readLauncher();

    await runUpdater({
      installExit: 0,
      env: {
        MC_UPDATE_ORIG_ROOT: installedRoot,
        NPM_CONFIG_PREFIX: prefix,
        MC_FAKE_VERSION: "9.9.9"
      }
    });

    expect(await readStatus(statusFile)).toMatchObject({ result: "ok", from: "0.0.1", to: "9.9.9" });
    expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual({ version: "9.9.9" });
    expect(await readLauncher()).toBe(originalLauncher);
    const log = await readFile(path.join(harnessRoot, ".mission-control", "update-relaunch.log"), "utf8");
    expect(log).toContain(`relaunched ${path.join(installedRoot, "dist", "server.js")}`);
  });

  it("records failed (not ok) when install succeeds but the new entry is missing", async () => {
    // Regression guard for the misleading-success bug: install exits 0 but the
    // new package root cannot be resolved, so the current install is relaunched.
    // The recorded outcome must NOT claim the update succeeded.
    await runUpdater({ installExit: 0 });
    const status = await readStatus(statusFile);
    expect(status?.result).toBe("failed");
    expect(status?.to).toBeNull();
    expect(typeof status?.message).toBe("string");
    expect((status?.message as string).length).toBeGreaterThan(0);
  });

  it.skipIf(windows)("opens the updated desktop app to sign in after Update now", async () => {
    const calls = path.join(workspace, "app-calls");
    await writeFile(path.join(binDir, "launchctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await runUpdater({
      installExit: 0, withCandidate: true,
      entry: 'require("node:fs").writeFileSync(process.env.MC_TEST_CALLS, process.argv.slice(2).join(" "))',
      env: { MC_LAUNCHD_SERVICE: "gui/501/test", MC_UPDATE_MODE: "now", MC_TEST_CALLS: calls }
    });
    expect(await readFile(calls, "utf8")).toBe("app open");
  });

  it.skipIf(windows).each(["idle", "now"])("uses launchd for %s when the opener is unavailable", async (mode) => {
    const launchctl = path.join(binDir, "launchctl");
    const calls = path.join(workspace, "launchctl-calls");
    await writeFile(launchctl, '#!/bin/sh\nprintf "%s\\n" "$@" > "$MC_TEST_LAUNCHCTL_CALLS"\n', { mode: 0o755 });
    const target = "gui/501/io.github.vladbutacu.mission-control";
    await runUpdater({
      installExit: 0, withCandidate: true,
      entry: 'process.exit(1)',
      env: { MC_LAUNCHD_SERVICE: target, MC_UPDATE_MODE: mode, MC_TEST_LAUNCHCTL_CALLS: calls }
    });
    const log = await readFile(path.join(harnessRoot, ".mission-control", "update-relaunch.log"), "utf8");
    expect(log.includes("App open failed")).toBe(mode === "now");
    expect(await readFile(calls, "utf8")).toBe(`kickstart\n${target}\n`);
    expect(await readStatus(statusFile)).toMatchObject({ result: "ok", to: "9.9.9" });
  });

  it("records failed when the global install itself fails", async () => {
    await runUpdater({ installExit: 1 });
    const status = await readStatus(statusFile);
    expect(status?.result).toBe("failed");
    expect(status?.to).toBeNull();
  });
});
