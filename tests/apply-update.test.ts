import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareUpdate } from "../scripts/update-prepare.mjs";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { claimAttempt, readAttempt, readBuild, writeBuild, recordPath, reconcileAttempt, transition } from "../scripts/update-record.mjs";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../scripts/apply-update.mjs", import.meta.url));
const pkg = "@example/mission-control";
const windows = process.platform === "win32";

describe("detached update preparation", () => {
  let dir: string;
  let root: string;
  let installation: string;
  let bin: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "mc-prepare-"));
    root = path.join(dir, "harness");
    installation = path.join(dir, "active");
    bin = path.join(dir, "bin");
    await ensureHarnessRepository(root);
    await mkdir(installation);
    await writeFile(path.join(installation, "running"), "old service");
    await mkdir(bin);
    const fake = [
      'const fs = require("node:fs"), p = require("node:path");',
      'const prefix = process.argv[process.argv.indexOf("--prefix") + 1];',
      'if (process.env.MC_EXIT_PARENT) {',
      'if (process.env.MC_EXTRA_CHILD) require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], {stdio:"inherit", detached:true});',
      'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => require(\'node:fs\').writeFileSync(process.env.MC_SENTINEL, \'alive\'), 4000)"], {stdio:"inherit"});',
      'process.exit(0);',
      '}',
      'if (process.env.MC_SLOW) {',
      'console.log("> @journeyapps/sqlcipher@6.0.0 install");',
      'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => require(\'node:fs\').writeFileSync(process.env.MC_SENTINEL, \'alive\'), 4000)"], {stdio:"ignore", detached:true});',
      'setInterval(() => {}, 1000);',
      '} else {',
      'const pkg = p.join(prefix, process.platform === "win32" ? "node_modules" : "lib/node_modules", "@example/mission-control");',
      'fs.mkdirSync(p.join(pkg, "dist"), {recursive:true});',
      'fs.mkdirSync(p.join(pkg, "bin"), {recursive:true});',
      'fs.mkdirSync(p.join(pkg, "scripts"), {recursive:true});',
      'fs.mkdirSync(p.join(pkg, "dist/ui"), {recursive:true});',
      'for (const f of ["scripts/check-node.mjs", "dist/server-main.js", "dist/ui/index.html"]) fs.writeFileSync(p.join(pkg, f), "valid");',
      'if (process.env.MC_MISSING_FILE) fs.unlinkSync(p.join(pkg, process.env.MC_MISSING_FILE));',
      'if (process.env.MC_INVALID_FILE) fs.writeFileSync(p.join(pkg, process.env.MC_INVALID_FILE), "const = ;");',
      'fs.writeFileSync(p.join(pkg, "package.json"), JSON.stringify({name:"@example/mission-control", version:process.env.MC_BAD_VERSION ? "0.0.0" : "2.0.0", bin:{"mission-control":"bin/mc.js"}}));',
      'fs.writeFileSync(p.join(pkg, "dist/server.js"), "process.exit(0)");',
      'if (process.env.MC_BROKEN_IMPORT) fs.writeFileSync(p.join(pkg, "dist/server.js"), "require(`./missing-chunk.js`)");',
      'fs.writeFileSync(p.join(pkg, "bin/mc.js"), "#!/usr/bin/env node");',
      'fs.chmodSync(p.join(pkg, "bin/mc.js"), 0o755);',
      'const b = p.join(prefix, process.platform === "win32" ? "" : "bin");',
      'fs.mkdirSync(b, {recursive:true});',
      'if (process.platform === "win32") fs.writeFileSync(p.join(b, "mission-control.cmd"), "bin\\\\mc.js");',
      'else fs.symlinkSync(p.join(pkg, "bin/mc.js"), p.join(b, "mission-control"));',
      'for (const n of ["@journeyapps/sqlcipher", "node-pty"]) {',
      'const d = p.join(pkg, "node_modules", n); fs.mkdirSync(d, {recursive:true});',
      'fs.writeFileSync(p.join(d, "index.js"), n === "node-pty" ? "exports.spawn = () => ({onExit: cb => cb({exitCode:0})})" : "module.exports = {}");',
      '}',
      'if (process.env.MC_NO_ENTRY) fs.unlinkSync(p.join(pkg, "dist/server.js"));',
      'if (process.env.MC_BAD_LINK) fs.unlinkSync(p.join(b, process.platform === "win32" ? "mission-control.cmd" : "mission-control"));',
      'if (process.env.MC_BAD_DB) fs.writeFileSync(p.join(pkg, "node_modules/@journeyapps/sqlcipher/index.js"), "throw Error(123)");',
      'if (process.env.MC_BAD_PTY) fs.writeFileSync(p.join(pkg, "node_modules/node-pty/index.js"), "exports.spawn = () => { throw Error(123) }");',
      '}'
    ].join("\n");
    await writeFile(path.join(bin, "fake.cjs"), fake);
    if (windows) await writeFile(path.join(bin, "npm.cmd"), '@"' + process.execPath + '" "%~dp0fake.cjs" %*\r\n');
    else {
      await writeFile(path.join(bin, "npm"), '#!/bin/sh\nexec "' + process.execPath + '" "' + path.join(bin, "fake.cjs") + '" "$@"\n');
      await chmod(path.join(bin, "npm"), 0o755);
      await writeFile(path.join(bin, "ps"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(bin, "ps"), 0o755);
    }
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function execute(id: string, extra: NodeJS.ProcessEnv = {}) {
    await run(process.execPath, [script], { env: {
      PATH: bin + path.delimiter + process.env["PATH"],
      SystemRoot: process.env["SystemRoot"],
      MC_UPDATE_HARNESS_ROOT: root, MC_UPDATE_ORIG_ROOT: installation,
      MC_UPDATE_PACKAGE: pkg, MC_UPDATE_ATTEMPT: id, MC_UPDATE_TARGET_VERSION: "2.0.0",
      ...extra
    }, timeout: 10000 });
  }
  async function prepare(extra: NodeJS.ProcessEnv = {}) {
    const attempt = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    await execute(attempt.id, extra);
  }
  it("prepares a standalone recovery prefix without an updater record", async () => {
    const prefix = path.join(dir, "standalone");
    await mkdir(prefix);
    const validate = await prepareUpdate({ prefix, packageName: pkg, target: "2.0.0",
      deadline: Date.now() + 15000, env: { ...process.env, PATH: bin + path.delimiter + process.env["PATH"] } });
    const candidate = await validate();
    expect(candidate.startsWith(prefix + path.sep)).toBe(true);
    expect(readAttempt(root)).toBeNull();
  }, 20000);
  it("prepares an exact verified candidate without changing the running installation", async () => {
    await prepare();
    expect(readAttempt(root)).toMatchObject({ stage: "finished", result: "failed", diagnostic: "cutover_failed", to: "2.0.0" });
    const attempt = readAttempt(root)!;
    expect(await readFile(path.join(root, ".mission-control", "update-logs", attempt.id + ".log"), "utf8")).toContain("prepared");
    expect(await readFile(path.join(installation, "running"), "utf8")).toBe("old service");
  });
  it("rejects an incorrect version and allows retry", async () => {
    await prepare({ MC_BAD_VERSION: "1" });
    expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic: "invalid_version" });
    await prepare();
    expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic: "cutover_failed" });
  });
  it.each([
    ["MC_BROKEN_IMPORT", "invalid_entry"],
    ["MC_NO_ENTRY", "invalid_entry"],
    ["MC_BAD_LINK", "invalid_candidate"],
    ["MC_BAD_DB", "database_failed"],
    ["MC_BAD_PTY", "terminal_failed"]
  ])("rejects %s without changing the installation", async (flag, diagnostic) => {
    await prepare({ [flag]: "1" });
    expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic });
    expect(await readFile(path.join(installation, "running"), "utf8")).toBe("old service");
  });
  it.each(["scripts/check-node.mjs", "dist/server-main.js", "dist/ui/index.html"])(
    "rejects a missing packaged dependency %s", async file => {
      await prepare({ MC_MISSING_FILE: file });
      expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic: "invalid_entry" });
    });
  it.each(["scripts/check-node.mjs", "dist/server-main.js"])(
    "rejects invalid syntax in %s", async file => {
      await prepare({ MC_INVALID_FILE: file });
      expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic: "invalid_entry" });
    });
  it.skipIf(windows)("kills the build process group on deadline and permits retry", async () => {
    const a = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    await writeFile(recordPath(root), JSON.stringify({ ...a, deadlineAt: new Date(Date.now() + 2000).toISOString() }));
    const sentinel = path.join(dir, "child-survived");
    await execute(a.id, { MC_SLOW: "1", MC_SENTINEL: sentinel });
    expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic: "install_deadline", progress: "database_build" });
    await new Promise(resolve => setTimeout(resolve, 4100));
    await expect(readFile(sentinel)).rejects.toThrow();
    await prepare();
    expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic: "cutover_failed" });
  }, 20000);
  it.skipIf(windows)("blocks retry while an unaccounted compiler holds the output pipe", async () => {
    const attempt = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    await writeFile(recordPath(root), JSON.stringify({ ...attempt, deadlineAt: new Date(Date.now() + 2000).toISOString() }));
    await execute(attempt.id, { MC_EXIT_PARENT: "1", MC_EXTRA_CHILD: "1", MC_SENTINEL: path.join(dir, "sentinel") });
    expect(reconcileAttempt(root)).toMatchObject({ result: "failed", diagnostic: "cleanup_failed" });
    expect(claimAttempt(root, "1.0.0", "2.0.0", "now", installation)).toBeNull();
  }, 10000);

  it.skipIf(windows)("stops a surviving compiler when npm exits with its pipes open", async () => {
    const attempt = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    await writeFile(recordPath(root), JSON.stringify({ ...attempt, deadlineAt: new Date(Date.now() + 2000).toISOString() }));
    const sentinel = path.join(dir, "compiler-survived");
    await execute(attempt.id, { MC_EXIT_PARENT: "1", MC_SENTINEL: sentinel });
    expect(readAttempt(root)).toMatchObject({ result: "failed", diagnostic: "install_deadline" });
    await new Promise(resolve => setTimeout(resolve, 4100));
    await expect(readFile(sentinel)).rejects.toThrow();
    await prepare();
  }, 20000);

  it.skipIf(windows)("stops the build after the updater dies before allowing retry", async () => {
    const attempt = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    const sentinel = path.join(dir, "orphan-build");
    const helper = spawn(process.execPath, [script], { stdio: "ignore", env: {
      PATH: bin + path.delimiter + process.env["PATH"],
      MC_UPDATE_HARNESS_ROOT: root, MC_UPDATE_ORIG_ROOT: installation,
      MC_UPDATE_PACKAGE: pkg, MC_UPDATE_ATTEMPT: attempt.id, MC_UPDATE_TARGET_VERSION: "2.0.0",
      MC_SLOW: "1", MC_SENTINEL: sentinel
    } });
    const closed = once(helper, "close");
    const waitFor = async (condition: () => boolean) => {
      for (let i = 0; i < 100; i++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw Error("Timed out waiting for build");
    };
    try {
      await waitFor(() => readAttempt(root)?.progress === "database_build");
      const token = readAttempt(root)?.buildToken;
      if (!token) throw Error("Missing build token");
      expect(readBuild(root, attempt.id, token)?.state).toBe("running");
      helper.kill("SIGKILL");
      await closed;
      if (readBuild(root, attempt.id, token)?.state !== "done") {
        expect(claimAttempt(path.join(dir, "other"), "1.0.0", "2.0.0", "now", installation)).toBeNull();
      }
      await waitFor(() => readBuild(root, attempt.id, token)?.state === "done");
      const reconciled = reconcileAttempt(root);
      expect(["interrupted", "failed"]).toContain(reconciled?.result);
      expect(reconciled?.buildToken).toBeUndefined();
      await new Promise(resolve => setTimeout(resolve, 4100));
      await expect(readFile(sentinel)).rejects.toThrow();
      await prepare();
      expect(readAttempt(root)).toMatchObject({ diagnostic: "cutover_failed" });
    } finally {
      if (helper.exitCode === null && helper.signalCode === null) helper.kill("SIGKILL");
    }
  }, 20000);

  it("keeps a dead owner locked until its build is confirmed stopped", async () => {
    const a = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    const token = "11111111-1111-4111-8111-111111111111";
    transition(root, a.id, { buildToken: token });
    writeBuild(root, a.id, token, "running");
    await rename(path.join(installation + ".update-lock", process.pid + "-" + a.id),
      path.join(installation + ".update-lock", "2147483647-" + a.id));
    await writeFile(recordPath(root), JSON.stringify({ ...a, ownerPid: 2147483647, buildToken: token }));
    expect(reconcileAttempt(root)).toMatchObject({ result: "failed", diagnostic: "cleanup_failed" });
    expect(claimAttempt(path.join(dir, "other"), "1.0.0", "2.0.0", "now", installation)).toBeNull();
    writeBuild(root, a.id, token, "done");
    expect(reconcileAttempt(root)).toMatchObject({ result: "interrupted", diagnostic: "owner_lost" });
    expect(claimAttempt(path.join(dir, "other"), "1.0.0", "2.0.0", "now", installation)).not.toBeNull();
  });

  it("makes confirmed cleanup retriable even without a retained build token", () => {
    const a = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    transition(root, a.id, { stage: "finished", result: "failed", diagnostic: "cleanup_failed" });
    expect(reconcileAttempt(root)).toMatchObject({ result: "interrupted", diagnostic: "owner_lost" });
  });

  it("rejects ownership transfer after reconciliation fences the old marker", async () => {
    const a = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    const lock = installation + ".update-lock";
    await rename(path.join(lock, process.pid + "-" + a.id), path.join(lock, process.pid + "-" + a.id + ".fence-test"));
    expect(transition(root, a.id, { ownerPid: process.ppid, stage: "installing" })).toBeNull();
  });
  it("preserves a live owner during the ownership publication window", async () => {
    const a = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    await writeFile(recordPath(root), JSON.stringify({ ...a, ownerPid: 2147483647 }));
    expect(reconcileAttempt(root)).toMatchObject({ id: a.id, result: null });
    expect(claimAttempt(path.join(dir, "other"), "1.0.0", "2.0.0", "now", installation)).toBeNull();
  });
  it("reconciles a lost owner and excludes another harness for the same installation", async () => {
    const a = claimAttempt(root, "1.0.0", "2.0.0", "idle", installation)!;
    expect(claimAttempt(path.join(dir, "other"), "1.0.0", "2.0.0", "now", installation)).toBeNull();
    await rename(path.join(installation + ".update-lock", process.pid + "-" + a.id),
      path.join(installation + ".update-lock", "2147483647-" + a.id));
    await writeFile(recordPath(root), JSON.stringify({ ...a, ownerPid: 2147483647 }));
    expect(reconcileAttempt(root)).toMatchObject({ result: "interrupted", diagnostic: "owner_lost" });
  });
});
