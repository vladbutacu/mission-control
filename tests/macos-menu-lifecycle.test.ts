import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changeMacMenu, inspectMacMenu } from "../src/server/macos-menu-settings.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { writeServerInfo } from "../src/server/control.ts";
import { runMacApp } from "../src/server/macos-app.ts";

vi.mock("node:child_process", { spy: true });
vi.mock("../src/server/macos-app.ts", () => ({
  runMacApp: vi.fn(),
  withMacAppMutation: (operation: (run: typeof runMacApp) => Promise<unknown>) => operation(runMacApp)
}));

describe("macOS menu lifecycle", () => {
  let home: string;
  let root: string;
  let packageRoot: string;
  let menu: string;
  let running: boolean;
  let loaded: boolean;
  let platform: PropertyDescriptor | undefined;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "mc-menu-lifecycle-"));
    root = path.join(home, "root");
    packageRoot = path.join(home, "package");
    menu = path.join(home, "Library/LaunchAgents/io.github.vladbutacu.mission-control.menu.plist");
    const config = path.join(home, "Applications/Mission Control.app/Contents/Resources/service.json");
    await Promise.all([ensureHarnessRepository(root), mkdir(packageRoot), mkdir(path.dirname(config), { recursive: true }), mkdir(path.dirname(menu), { recursive: true })]);
    await writeFile(config, JSON.stringify({ root, port: 4827 }));
    await writeServerInfo(root, { pid: process.pid, port: 4827, host: "127.0.0.1", startedAt: "" });
    await writeFile(menu.replace(".menu.plist", ".plist"), "fixture");
    vi.stubEnv("HOME", home);
    vi.stubEnv("MC_LAUNCHD_SERVICE", `gui/${process.getuid?.()}/io.github.vladbutacu.mission-control`);
    platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    running = false;
    loaded = false;
    vi.mocked(execFileSync).mockImplementation((file, args) => {
      if (file === "/usr/libexec/PlistBuddy") return String(args?.[1]).includes("HARNESS_PACKAGE_ROOT") ? packageRoot : String(args?.[1]).includes("PORT") ? "4827" : root;
      if (file === "/bin/launchctl") {
        if (args?.[0] === "print") {
          if (String(args[1]).endsWith(".mission-control")) return `job = {\n\tstate = running\n\tpid = ${process.pid}\n}\n`;
          if (!loaded) throw Object.assign(Error("not loaded"), { status: 113 });
          return `job = {\n\tstate = ${running ? "running" : "waiting"}\n\tother = {\n\t\tstate = running\n\t}\n}\n`;
        }
        if (args?.[0] === "bootstrap") loaded = true;
        if (args?.[0] === "kickstart") running = true;
      }
      return "";
    });
  });
  afterEach(async () => {
    if (platform) Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
    vi.mocked(execFileSync).mockRestore();
    vi.mocked(runMacApp).mockReset();
    await rm(home, { recursive: true, force: true });
  });
  it("distinguishes login registration from a stopped job and starts it", async () => {
    await writeFile(menu, "fixture");
    loaded = true;
    const context = { root, packageRoot };
    expect(await inspectMacMenu(context)).toEqual({ available: true, enabled: true, running: false });
    expect(await changeMacMenu(context, "start")).toEqual({ available: true, enabled: true, running: true });
  });
  it("rejects a different installation and unsupported hosts", async () => {
    expect((await inspectMacMenu({ root: packageRoot, packageRoot })).available).toBe(false);
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    expect((await inspectMacMenu({ root, packageRoot })).available).toBe(false);
    await expect(changeMacMenu({ root, packageRoot }, "enable")).rejects.toThrow("macOS");
    expect(runMacApp).not.toHaveBeenCalled();
  });
  it("removes registration on disable", async () => {
    await writeFile(menu, "fixture");
    loaded = running = true;
    vi.mocked(runMacApp).mockImplementation(async () => { await rm(menu); loaded = running = false; return ""; });
    expect(await changeMacMenu({ root, packageRoot }, "disable")).toEqual({ available: true, enabled: false, running: false });
  });
  it("rejects a manually started or differently configured dashboard", async () => {
    vi.stubEnv("MC_LAUNCHD_SERVICE", undefined);
    expect((await inspectMacMenu({ root, packageRoot })).available).toBe(false);
    vi.stubEnv("MC_LAUNCHD_SERVICE", `gui/${process.getuid?.()}/io.github.vladbutacu.mission-control`);
    await writeServerInfo(root, { pid: process.pid, port: 4828, host: "127.0.0.1", startedAt: "" });
    expect((await inspectMacMenu({ root, packageRoot })).available).toBe(false);
  });
  it("reports and stops an orphaned running companion", async () => {
    loaded = running = true;
    const context = { root, packageRoot };
    expect(await inspectMacMenu(context)).toEqual({ available: true, enabled: false, running: true });
    vi.mocked(execFileSync).mockImplementation((file, args) => {
      if (file === "/usr/libexec/PlistBuddy") return String(args?.[1]).includes("HARNESS_PACKAGE_ROOT") ? packageRoot : String(args?.[1]).includes("PORT") ? "4827" : root;
      if (args?.[0] === "print" && String(args[1]).endsWith(".mission-control")) return `job = {\n\tstate = running\n\tpid = ${process.pid}\n}\n`;
      if (args?.[0] === "print") {
        if (!loaded) throw Object.assign(Error("not loaded"), { status: 113 });
        return "job = {\n\tstate = running\n}\n";
      }
      if (args?.[0] === "bootout") loaded = running = false;
      return "";
    });
    expect(await changeMacMenu(context, "disable")).toEqual({ available: true, enabled: false, running: false });
  });
  it("propagates inspection errors instead of claiming the job stopped", async () => {
    vi.mocked(execFileSync).mockImplementation((file, args) => {
      if (file === "/usr/libexec/PlistBuddy") return String(args?.[1]).includes("HARNESS_PACKAGE_ROOT") ? packageRoot : String(args?.[1]).includes("PORT") ? "4827" : root;
      if (String(args?.[1]).endsWith(".mission-control")) return `job = {\n\tstate = running\n\tpid = ${process.pid}\n}\n`;
      throw Object.assign(Error("launchctl timeout"), { code: "ETIMEDOUT" });
    });
    await expect(inspectMacMenu({ root, packageRoot })).rejects.toThrow("launchctl timeout");
  });
  it("surfaces failed starts", async () => {
    await writeFile(menu, "fixture");
    loaded = true;
    vi.mocked(execFileSync).mockImplementation((file, args) => {
      if (file === "/usr/libexec/PlistBuddy") return String(args?.[1]).includes("HARNESS_PACKAGE_ROOT") ? packageRoot : String(args?.[1]).includes("PORT") ? "4827" : root;
      if (args?.[0] === "print" && String(args[1]).endsWith(".mission-control")) return `job = {\n\tstate = running\n\tpid = ${process.pid}\n}\n`;
      if (args?.[0] === "print") return "job = {\n\tstate = waiting\n}\n";
      throw Error("launch failed");
    });
    await expect(changeMacMenu({ root, packageRoot }, "start")).rejects.toThrow("launch failed");
  });
});
