import { readdir, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recoverMacApp } from "../scripts/mac-recovery.mjs";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { claimAttempt, readAttempt, recordPath, writeBuild } from "../scripts/update-record.mjs";
import { switchJournal } from "../scripts/update-switch.mjs";

describe("macOS standalone recovery", () => {
  let dir: string;
  let root: string;
  let installation: string;
  let config: { root: string; packageRoot: string; port: number; version: string };
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "mc-recovery-")));
    root = path.join(dir, "harness");
    await ensureHarnessRepository(root);
    installation = path.join(dir, "lib", "node_modules", "@vladbutacu", "mission-control");
    await mkdir(path.dirname(installation), { recursive: true });
    await mkdir(path.join(dir, "bin"));
    await symlink("../lib/node_modules/@vladbutacu/mission-control/bin/mc.js", path.join(dir, "bin", "mission-control"));
    await mkdir(path.dirname(switchJournal(root)), { recursive: true });
    config = { root, packageRoot: installation, port: 4827, version: "2.0.0" };
  });
  afterEach(async () => { vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }); });

  async function healthyService() {
    await mkdir(path.join(root, "data", "state"), { recursive: true });
    await mkdir(path.join(root, "data", "auth"), { recursive: true });
    await writeFile(path.join(root, "data", "state", "server.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: 4827 }));
    await writeFile(path.join(root, "data", "auth", "token"), "fixture");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true })));
  }

  it("restores a journal across the missing package rename gap before opening", async () => {
    const retired = installation + ".update-previous";
    const candidate = path.join(path.dirname(installation), ".mc-update-fixture", "candidate");
    await mkdir(path.join(retired, "dist"), { recursive: true });
    await writeFile(path.join(retired, "dist", "server.js"), "old");
    await mkdir(candidate, { recursive: true });
    await writeFile(switchJournal(root), JSON.stringify({ installation, retired, candidate, phase: "moving" }));
    const confirm = vi.fn(() => false);
    const open = vi.fn(async () => (await readFile(path.join(installation, "dist", "server.js"), "utf8")) === "old");
    expect(await recoverMacApp(config, { confirm, open })).toBe(true);
    expect(open).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("opens a non-global installation without offering package replacement", async () => {
    const local = path.join(dir, "local");
    await mkdir(path.join(local, "dist"), { recursive: true });
    await writeFile(path.join(local, "dist", "server.js"), "fixture");
    const confirm = vi.fn(() => false);
    expect(await recoverMacApp({ ...config, packageRoot: local }, { open: () => true, confirm })).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("requires confirmation when the package and service are unavailable", async () => {
    const confirm = vi.fn(() => false);
    const open = vi.fn(() => false);
    const alert = vi.fn();
    expect(await recoverMacApp(config, { confirm, open, alert })).toBe(false);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Reinstall version 2.0.0"));
    expect(open).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("uses the installed version as a floor when the attempt and journal are gone", async () => {
    await mkdir(installation, { recursive: true });
    await writeFile(path.join(installation, "package.json"), JSON.stringify({ name: "@vladbutacu/mission-control", version: "3.0.0" }));
    const confirm = vi.fn(() => false);
    await recoverMacApp(config, { confirm, alert: vi.fn() });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Reinstall version 3.0.0"));
  });

  it("rejects a target changed while confirmation was pending", async () => {
    const prepare = vi.fn();
    const confirm = async () => {
      await writeFile(switchJournal(root), JSON.stringify({
        installation, retired: installation + ".update-previous",
        candidate: path.join(path.dirname(installation), ".mc-update-old", "candidate"),
        phase: "startup", target: "3.0.0"
      }));
      return true;
    };
    expect(await recoverMacApp(config, { confirm, prepare, alert: vi.fn() })).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("reconciles an interrupted attempt before reclaiming its lock", async () => {
    const attempt = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    const lock = installation + ".update-lock";
    await rename(path.join(lock, process.pid + "-" + attempt.id), path.join(lock, "2147483647-" + attempt.id));
    await writeFile(recordPath(root), JSON.stringify({ ...attempt, ownerPid: 2147483647 }));
    expect(await recoverMacApp(config, { confirm: () => false, alert: vi.fn() })).toBe(false);
    expect(readAttempt(root)).toMatchObject({ result: "interrupted", diagnostic: "owner_lost" });
  });

  it("reinstalls a missing startup package without downgrading the journal target", async () => {
    await mkdir(installation + ".update-previous");
    await writeFile(switchJournal(root), JSON.stringify({
      installation, retired: installation + ".update-previous",
      candidate: path.join(path.dirname(installation), ".mc-update-old", "candidate"),
      phase: "startup", target: "3.0.0"
    }));
    const confirm = vi.fn(() => true);
    const prepare = async ({ prefix, target }: { prefix: string; target: string }) => {
      expect(target).toBe("3.0.0");
      const candidate = path.join(prefix, "candidate");
      await mkdir(candidate);
      await writeFile(path.join(candidate, "version"), target);
      return async () => candidate;
    };
    expect(await recoverMacApp(config, { confirm, prepare, open: () => true, alert: vi.fn() })).toBe(true);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Reinstall version 3.0.0"));
    expect(await readFile(path.join(installation, "version"), "utf8")).toBe("3.0.0");
  });

  it("reclaims a dead launcher lock and repairs forward after startup began", async () => {
    const retired = installation + ".update-previous";
    await mkdir(installation, { recursive: true });
    await mkdir(path.join(installation, "dist"));
    await writeFile(path.join(installation, "dist", "server.js"), "broken");
    await writeFile(path.join(installation, "package.json"), JSON.stringify({ name: "@vladbutacu/mission-control", version: "2.0.0" }));
    await writeFile(path.join(installation, "version"), "broken-new");
    await mkdir(retired);
    await writeFile(path.join(retired, "version"), "old");
    await writeFile(switchJournal(root), JSON.stringify({
      installation, retired, candidate: path.join(path.dirname(installation), ".mc-update-old", "candidate"),
      phase: "startup", target: "2.0.0"
    }));
    await mkdir(installation + ".update-lock");
    await writeFile(path.join(installation + ".update-lock", "2147483647-launcher"), "");
    await mkdir(installation + ".updating");
    const open = vi.fn(async () => false);
    const alert = vi.fn();
    const prepare = async ({ prefix }: { prefix: string }) => {
      const candidate = path.join(prefix, "candidate");
      await mkdir(candidate);
      await writeFile(path.join(candidate, "version"), "repaired-new");
      return async () => candidate;
    };
    expect(await recoverMacApp(config, { confirm: () => true, open, alert, prepare })).toBe(false);
    expect(open).toHaveBeenCalledTimes(2);
    expect(alert).toHaveBeenCalledOnce();
    expect(await readFile(path.join(installation, "version"), "utf8")).toBe("repaired-new");
    expect(await readFile(path.join(retired, "version"), "utf8")).toBe("old");
    expect(await readFile(path.join(installation + ".update-failed", "version"), "utf8")).toBe("broken-new");
  });

  it("reclaims a dead updater lock before restoring a missing package", async () => {
    const retired = installation + ".update-previous";
    await mkdir(path.join(retired, "dist"), { recursive: true });
    await writeFile(path.join(retired, "dist", "server.js"), "old");
    await writeFile(switchJournal(root), JSON.stringify({
      installation, retired, candidate: path.join(path.dirname(installation), ".mc-update-old", "candidate"), phase: "moving"
    }));
    await mkdir(installation + ".update-lock");
    await writeFile(path.join(installation + ".update-lock", "2147483647-12345678-1234-1234-1234-123456789012"), "");
    expect(await recoverMacApp(config, { open: () => true, confirm: () => false, alert: vi.fn() })).toBe(true);
  });

  it("retains an unconfirmed build lock and opens a healthy service without repairing", async () => {
    await mkdir(path.join(installation, "dist"), { recursive: true });
    await writeFile(path.join(installation, "dist", "server.js"), "fixture");
    await healthyService();
    const attempt = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    const token = "12345678-1234-1234-1234-123456789012";
    writeBuild(root, attempt.id, token, "blocked");
    const lock = installation + ".update-lock";
    await rename(path.join(lock, process.pid + "-" + attempt.id), path.join(lock, "2147483647-" + attempt.id));
    await writeFile(recordPath(root), JSON.stringify({ ...attempt, ownerPid: 2147483647, buildToken: token, result: "failed", diagnostic: "cleanup_failed" }));
    const open = vi.fn(() => true);
    expect(await recoverMacApp(config, { open, alert: vi.fn() })).toBe(true);
    expect(await readdir(lock)).toHaveLength(1);
    expect(open).toHaveBeenCalledOnce();
  });

  it("quarantines an unconfirmed repair build and warns before another repair", async () => {
    const prepare = async (options: { prefix: string }) => {
      const { prefix, root: state, attemptId, registerBuild } = options as {
        prefix: string; root: string; attemptId: string; registerBuild: (token: string) => void
      };
      const token = "12345678-1234-1234-1234-123456789012";
      registerBuild(token);
      writeBuild(state, attemptId, token, "blocked");
      await writeFile(path.join(prefix, "build"), "unconfirmed");
      throw Error("cleanup_failed");
    };
    const alert = vi.fn();
    expect(await recoverMacApp(config, { confirm: () => true, prepare, alert })).toBe(false);
    const quarantines = (await readdir(path.dirname(installation))).filter(name => name.endsWith("-quarantine"));
    expect(quarantines).toHaveLength(1);
    expect(await readFile(path.join(path.dirname(installation), quarantines[0]!, "build"), "utf8")).toBe("unconfirmed");
    const confirm = vi.fn(() => true);
    expect(await recoverMacApp(config, { confirm, alert })).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(alert).toHaveBeenLastCalledWith(expect.stringContaining("cleanup"));
  });

  it.each(["queued", "preparing", "installing", "validating", "prepared"])(
    "opens a running service during %s without reclaiming its lock", async stage => {
      await mkdir(path.join(installation, "dist"), { recursive: true });
      await writeFile(path.join(installation, "dist", "server.js"), "fixture");
      await healthyService();
      const attempt = claimAttempt(root, "1.0.0", "2.0.0", "idle", installation)!;
      await writeFile(recordPath(root), JSON.stringify({ ...attempt, stage }));
      const open = vi.fn(() => true);
      const confirm = vi.fn(() => false);
      expect(await recoverMacApp(config, { open, confirm, alert: vi.fn() })).toBe(true);
      expect(open).toHaveBeenCalledOnce();
      expect(confirm).not.toHaveBeenCalled();
      expect(readAttempt(root)).toMatchObject({ id: attempt.id, result: null, stage });
    }
  );

  it.each(["handoff", "switching", "starting"])("blocks opening during %s", async stage => {
    await mkdir(path.join(installation, "dist"), { recursive: true });
    await writeFile(path.join(installation, "dist", "server.js"), "fixture");
    await healthyService();
    const attempt = claimAttempt(root, "1.0.0", "2.0.0", "now", installation)!;
    await writeFile(recordPath(root), JSON.stringify({ ...attempt, stage }));
    const open = vi.fn(() => true);
    expect(await recoverMacApp(config, { open, alert: vi.fn() })).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("blocks opening during preparation when the service does not answer", async () => {
    await mkdir(path.join(installation, "dist"), { recursive: true });
    await writeFile(path.join(installation, "dist", "server.js"), "fixture");
    await healthyService();
    vi.stubGlobal("fetch", vi.fn(async () => { throw Error("offline"); }));
    claimAttempt(root, "1.0.0", "2.0.0", "idle", installation);
    const open = vi.fn(() => true);
    expect(await recoverMacApp(config, { open, alert: vi.fn() })).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("does not offer repair if opening during preparation fails", async () => {
    await mkdir(path.join(installation, "dist"), { recursive: true });
    await writeFile(path.join(installation, "dist", "server.js"), "fixture");
    await healthyService();
    claimAttempt(root, "1.0.0", "2.0.0", "idle", installation);
    const confirm = vi.fn(() => true);
    expect(await recoverMacApp(config, { open: () => false, confirm, alert: vi.fn() })).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("does not recover a journal while an updater owns the guard", async () => {
    await mkdir(installation + ".updating");
    await writeFile(path.join(installation + ".updating", String(process.pid)), "");
    const confirm = vi.fn(() => false);
    const open = vi.fn(() => false);
    await recoverMacApp(config, { confirm, open, alert: vi.fn() });
    expect(open).not.toHaveBeenCalled();
  });
});
