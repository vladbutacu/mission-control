import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { homedir } from "node:os";
import path from "node:path";
import { readMenuShortcuts, requestMenuShortcuts, shortcutStartupPending } from "./macos-menu-shortcuts.ts";
import type { MacShortcutChange } from "../shared/macos-menu-shortcuts.ts";
import type { MacMenuAction, MacMenuStatus } from "../shared/macos-menu-settings.ts";
import { readServerInfo } from "./control.ts";
import { withMacAppMutation } from "./macos-app.ts";

const LABEL = "io.github.vladbutacu.mission-control";
const commands = { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] } as const;

export interface MacMenuContext { root: string; packageRoot: string | undefined }

function paths() {
  const home = homedir();
  return {
    config: path.join(home, "Applications", "Mission Control.app", "Contents", "Resources", "service.json"),
    service: path.join(home, "Library", "LaunchAgents", LABEL + ".plist"),
    menu: path.join(home, "Library", "LaunchAgents", LABEL + ".menu.plist"),
    target: `gui/${process.getuid?.()}/${LABEL}.menu`
  };
}

function launchctl(...args: string[]) {
  return execFileSync("/bin/launchctl", args, { ...commands, stdio: [...commands.stdio] }).trim();
}

function serviceState(target: string) {
  try {
    const output = launchctl("print", target);
    const pid = /^\tpid = (\d+)$/m.exec(output);
    return { loaded: true, running: /^\tstate = running$/m.test(output), pid: pid ? Number(pid[1]) : null };
  } catch (error) {
    if ((error as { status?: number }).status === 113) return { loaded: false, running: false, pid: null };
    throw error;
  }
}

/** Only the server registered for this app can manage its companion. */
export async function inspectMacMenu(context: MacMenuContext): Promise<MacMenuStatus> {
  const unavailable = (reason: string): MacMenuStatus => ({ available: false, enabled: false, running: false, reason });
  if (process.platform !== "darwin") return unavailable("The menu bar companion is available on macOS.");
  const p = paths();
  if (!context.packageRoot || !existsSync(p.config) || !existsSync(p.service)) {
    return unavailable("Install the Mission Control macOS app first.");
  }
  try {
    const config = JSON.parse(await readFile(p.config, "utf8")) as { root?: string; port?: number };
    const target = `gui/${process.getuid?.()}/${LABEL}`;
    const info = await readServerInfo(context.root);
    if (process.env["MC_LAUNCHD_SERVICE"] !== target || !info || info.pid !== process.pid ||
        info.host !== "127.0.0.1" || info.port !== config.port) {
      return unavailable("This dashboard is not the registered macOS service.");
    }
    const readKey = (key: string) => execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :EnvironmentVariables:${key}`, p.service], {
      ...commands, stdio: [...commands.stdio]
    }).trim();
    if (readKey("PORT") !== String(config.port)) return unavailable("The registered macOS service port does not match.");
    const [root, registeredRoot, packageRoot, registeredPackage] = await Promise.all([
      realpath(context.root), realpath(readKey("HARNESS_ROOT")),
      realpath(context.packageRoot), realpath(readKey("HARNESS_PACKAGE_ROOT"))
    ]);
    if (!config.root || await realpath(config.root) !== root || root !== registeredRoot || packageRoot !== registeredPackage) {
      return unavailable("This dashboard does not belong to the installed macOS app.");
    }
  } catch {
    return unavailable("Could not verify the installed macOS app.");
  }
  const job = serviceState(`gui/${process.getuid?.()}/${LABEL}`);
  if (!job.running || job.pid !== process.pid) return unavailable("This dashboard is not the registered macOS service.");
  const enabled = existsSync(p.menu);
  const menu = serviceState(p.target);
  const shortcuts = menu.running && menu.pid ? await readMenuShortcuts(context.root, menu.pid) : undefined;
  const initializing = !shortcuts && menu.running && menu.pid && shortcutStartupPending(menu.pid);
  return { available: true, enabled, running: menu.running, ...(shortcuts ? { shortcuts } : {}),
    ...(initializing ? { shortcutsInitializing: true } : {}) };
}

export async function changeMacMenu(context: MacMenuContext, action: MacMenuAction): Promise<MacMenuStatus> {
  if (process.platform !== "darwin") throw Error("The menu bar companion is available on macOS.");
  return withMacAppMutation(async (runMacApp) => {
    const before = await inspectMacMenu(context);
    if (!before.available || !context.packageRoot) throw Error(before.reason ?? "macOS menu unavailable.");
    if (action === "enable" && !before.enabled) {
      const p = paths();
      if (serviceState(p.target).loaded) launchctl("bootout", p.target);
      await runMacApp("menu", { ...context, packageRoot: context.packageRoot });
    }
    if (action === "disable") {
      const p = paths();
      if (before.enabled) await runMacApp("menu-off", { ...context, packageRoot: context.packageRoot });
      else if (serviceState(p.target).loaded) launchctl("bootout", p.target);
    }
    if (action === "start" || (action === "enable" && before.enabled)) {
      if (!before.enabled) throw Error("Enable the menu companion first.");
      const p = paths();
      if (!serviceState(p.target).loaded) launchctl("bootstrap", `gui/${process.getuid?.()}`, p.menu);
      if (!serviceState(p.target).running) launchctl("kickstart", p.target);
    }
    if (action === "enable" || action === "start") {
      const deadline = Date.now() + 5_000;
      while (!serviceState(paths().target).running && Date.now() < deadline) await sleep(100);
    }
    const after = await inspectMacMenu(context);
    if ((action === "enable" || action === "start") && !after.running) {
      throw Error("The menu companion did not start. Check the Mission Control service logs.");
    }
    if (action === "disable" && (after.enabled || serviceState(paths().target).loaded)) throw Error("The menu companion could not be disabled.");
    return after;
  });
}

export async function changeMenuShortcut(context: MacMenuContext, change: MacShortcutChange): Promise<MacMenuStatus> {
  if (process.platform !== "darwin") throw Error("The menu bar companion is available on macOS.");
  return withMacAppMutation(async () => {
    const before = await inspectMacMenu(context);
    if (!before.available || !before.running || !before.shortcuts) {
      throw Error("Start or update the menu companion to manage shortcuts.");
    }
    const pid = serviceState(paths().target).pid;
    if (!pid) throw Error("The menu companion stopped.");
    const shortcuts = await requestMenuShortcuts(context.root, change, 2000, pid);
    if (shortcuts[change.shortcut] !== change.value) throw Error("The menu companion did not apply the shortcut.");
    return { ...before, shortcuts };
  });
}
