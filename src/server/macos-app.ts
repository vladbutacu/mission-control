import { execFile, execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { withFileLock } from "../core/infra/fs.ts";
import { checkDashboardPort, launchFile } from "./dashboard-access.ts";
import { isPidAlive, readRunningServerInfo, readServerInfo } from "./control.ts";

const LABEL = "io.github.vladbutacu.mission-control";
const ICON = "mission-control.icns";
const COMMAND_OPTIONS: ExecFileSyncOptionsWithStringEncoding = {
  encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"]
};

function string(value: string): string {
  const xml = value.replace(/[&<>]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]!);
  return `<string>${xml}</string>`;
}

function plist(entries: Record<string, string>): string {
  const contents = Object.entries(entries).map(([key, value]) => `<key>${key}</key>${value}`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${contents}
</dict></plist>
`;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const RECOVERY_FILES = ["mac-recovery.mjs", "update-prepare.mjs", "update-switch.mjs", "update-record.mjs"];

function legacyLauncher(node: string, entry: string): string {
  return `#!/bin/sh
if message=$(${quote(node)} ${quote(entry)} app open 2>&1); then exit 0; fi
exec /usr/bin/osascript -e 'on run argv' -e 'display alert "Mission Control" message (item 1 of argv)' -e 'end run' "$message"
`;
}

function recoveryLauncher(node: string, resources: string): string {
  return `#!/bin/sh
exec ${quote(node)} ${quote(path.join(resources, "mac-recovery.mjs"))} ${quote(path.join(resources, "service.json"))}
`;
}

async function atomicFile(file: string, write: (temporary: string) => Promise<void>): Promise<void> {
  const temporary = file + "." + randomUUID();
  try {
    await write(temporary);
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

async function installRecovery(resources: string, packageRoot: string, config: Record<string, unknown>, node: string): Promise<void> {
  const sources = RECOVERY_FILES.map(name => path.join(packageRoot, "scripts", name));
  await Promise.all(sources.map(source => access(source, constants.R_OK)));
  for (const [index, name] of RECOVERY_FILES.entries()) {
    await atomicFile(path.join(resources, name), temporary => copyFile(sources[index]!, temporary, constants.COPYFILE_EXCL));
  }
  await atomicFile(path.join(resources, "service.json"), temporary => writeFile(temporary, JSON.stringify(config), { mode: 0o600, flag: "wx" }));
  await atomicFile(path.join(resources, "..", "MacOS", "mission-control"), temporary =>
    writeFile(temporary, recoveryLauncher(node, resources), { mode: 0o755, flag: "wx" }));
}

function signedApp(app: string): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("/usr/bin/codesign", ["-dv", app], COMMAND_OPTIONS);
    return true;
  } catch { return false; }
}

async function recoveryConfig(root: string, port: number, packageRoot: string): Promise<{ root: string; port: number; packageRoot: string; version: string }> {
  const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8")) as { version: string };
  return { root, port, packageRoot, version: manifest.version };
}

function launchctl(...args: string[]): string {
  return execFileSync("/bin/launchctl", args, COMMAND_OPTIONS).trim();
}

function loaded(target: string): boolean {
  try {
    launchctl("print", target);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 113) return false;
    throw error;
  }
}

async function checkPort(port: number): Promise<void> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", () => probe.close((error) => error ? reject(error) : resolve()));
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") throw new Error(`Port ${port} is already in use. Stop the existing server before installing the app.`);
    throw error;
  });
}

async function nodePath(): Promise<string> {
  const executable = await realpath(process.execPath);
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    if (await realpath(candidate).catch(() => null) === executable) return candidate;
  }
  return executable;
}

export async function upgradeMacLauncher(root: string, packageRoot: string): Promise<void> {
  const app = path.join(homedir(), "Applications", "Mission Control.app");
  const resources = path.join(app, "Contents", "Resources");
  const executable = path.join(app, "Contents", "MacOS", "mission-control");
  try {
    const canonicalHome = await realpath(homedir());
    const canonicalApp = path.join(canonicalHome, "Applications", "Mission Control.app");
    for (const [file, expected] of [[app, canonicalApp], [resources, path.join(canonicalApp, "Contents", "Resources")],
      [executable, path.join(canonicalApp, "Contents", "MacOS", "mission-control")]]) {
      if (await realpath(file!) !== expected) return;
    }
    const config = JSON.parse(await readFile(path.join(resources, "service.json"), "utf8")) as { root: string; port: number };
    if (config.root !== root || !Number.isInteger(config.port) || signedApp(app)) return;
    const node = await nodePath();
    const launcher = await readFile(executable, "utf8");
    if (launcher === legacyLauncher(node, path.join(packageRoot, "dist", "server.js"))) {
      await installRecovery(resources, packageRoot, await recoveryConfig(root, config.port, packageRoot), node);
    } else if (launcher === recoveryLauncher(node, resources)) {
      const current = config as { root: string; port: number; packageRoot?: string; version?: string };
      if (current.packageRoot !== packageRoot) return;
      const updated = await recoveryConfig(root, config.port, packageRoot);
      if (updated.version !== current.version) {
        await atomicFile(path.join(resources, "service.json"), temporary =>
          writeFile(temporary, JSON.stringify(updated), { mode: 0o600, flag: "wx" }));
      }
    }
  } catch {
    // A desktop integration failure must not prevent the server from starting.
  }
}

async function startService(target: string, root: string, port: number): Promise<void> {
  const pid = Number(launchctl("kickstart", "-p", target));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("launchd did not return a Mission Control process ID.");

  const deadline = Date.now() + 30_000;
  do {
    const info = await readServerInfo(root);
    if (info?.pid === pid && info.port === port && info.host === "127.0.0.1" && isPidAlive(pid)) return;
    if (!isPidAlive(pid)) break;
    await sleep(200);
  } while (Date.now() < deadline);
  throw new Error("Mission Control did not start. Run `mission-control app logs` for details.");
}

export function withMacAppMutation<T>(operation: (run: typeof runMacAppCommand) => Promise<T>): Promise<T> {
  const home = homedir();
  // The app is shared by all harness roots. A cold Swift build can outlast the default lock.
  return withFileLock(home, "Library/Caches/" + LABEL + ".menu", () => operation(runMacAppCommand), { staleMs: 300_000, maxAttempts: 1500, retryDelayMs: 100 });
}

export function runMacApp(command: string | undefined, context: { root: string; packageRoot: string }): Promise<string> {
  if (["install", "uninstall", "menu", "menu-off"].includes(command ?? "")) {
    return withMacAppMutation(run => run(command, context));
  }
  return runMacAppCommand(command, context);
}

async function runMacAppCommand(
  command: string | undefined,
  { root, packageRoot }: { root: string; packageRoot: string }
): Promise<string> {
  const home = homedir();
  const app = path.join(home, "Applications", "Mission Control.app");
  const contents = path.join(app, "Contents");
  const resources = path.join(contents, "Resources");
  const config = path.join(resources, "service.json");
  const registration = path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
  const log = path.join(home, "Library", "Logs", "Mission Control.log");
  const domain = `gui/${process.getuid?.()}`;
  const target = `${domain}/${LABEL}`;

  if (command === "install") {
    const port = Number(process.env["PORT"] ?? 4827);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
    checkDashboardPort(port);
    if (loaded(target) || existsSync(registration)) throw new Error("The Mission Control service is already installed.");
    if (await readRunningServerInfo(root)) {
      throw new Error("Stop the running Mission Control server before installing the app.");
    }
    await checkPort(port);

    const entry = path.join(packageRoot, "dist", "server.js");
    const icon = path.join(packageRoot, "bin", ICON);
    const packagePath = await realpath(packageRoot);
    if (packagePath.split(path.sep).includes("_npx")) {
      throw new Error("Install Mission Control with npm install -g before installing the macOS app.");
    }
    await Promise.all([
      access(entry, constants.R_OK), access(icon, constants.R_OK),
      access(path.join(packageRoot, "dist", "ui", "index.html"), constants.R_OK)
    ]);
    const node = await nodePath();
    const env: Record<string, string> = {
      HARNESS_PACKAGE_ROOT: packageRoot,
      HARNESS_ROOT: root,
      PORT: String(port),
      MC_LAUNCHD_SERVICE: target,
      PATH: `${path.dirname(node)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
    };
    for (const key of ["HARNESS_AUTONOMY", "HARNESS_DAEMON_INTERVAL_MS", "HARNESS_RUNNER_MODE", "HARNESS_AGENTKIT_ROOT"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    const sam = process.env["HARNESS_SAM_CONFIG"];
    if (sam) {
      env["HARNESS_SAM_CONFIG"] = path.resolve(sam);
      await access(env["HARNESS_SAM_CONFIG"], constants.R_OK);
      const pi = process.env["PI_CODING_AGENT_DIR"];
      if (pi) env["PI_CODING_AGENT_DIR"] = path.resolve(pi);
    }
    const environment = Object.entries(env).map(([key, value]) => `<key>${key}</key>${string(value)}`).join("");
    launchctl("print", domain);
    await mkdir(path.dirname(app), { recursive: true });
    await mkdir(app).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error(`${app} already exists.`);
      throw error;
    });

    let wroteRegistration = false;
    let bootstrapped = false;
    try {
      await mkdir(resources, { recursive: true });
      const executable = path.join(contents, "MacOS", "mission-control");
      await mkdir(path.dirname(executable), { recursive: true });
      await installRecovery(resources, packageRoot, await recoveryConfig(root, port, packageRoot), node);
      await copyFile(icon, path.join(resources, ICON));
      await writeFile(path.join(contents, "Info.plist"), plist({
        CFBundleName: string("Mission Control"),
        CFBundleIdentifier: string(`${LABEL}.app`),
        CFBundleExecutable: string("mission-control"),
        CFBundlePackageType: string("APPL"),
        CFBundleIconFile: string(ICON)
      }));
      await mkdir(path.dirname(log), { recursive: true });
      await mkdir(path.dirname(registration), { recursive: true });
      await writeFile(registration, plist({
        Label: string(LABEL),
        ProgramArguments: `<array>${string(node)}${string(entry)}</array>`,
        EnvironmentVariables: `<dict>${environment}</dict>`,
        RunAtLoad: "<true/>",
        StandardOutPath: string(log),
        StandardErrorPath: string(log)
      }), { flag: "wx", mode: 0o600 });
      wroteRegistration = true;
      launchctl("bootstrap", domain, registration);
      bootstrapped = true;
      await startService(target, root, port);
    } catch (error) {
      if (bootstrapped) launchctl("bootout", target);
      if (wroteRegistration) await rm(registration, { force: true });
      await rm(app, { recursive: true, force: true });
      throw error;
    }
    return `Installed ${app}. Mission Control is running and will start at login.`;
  }

  if (!["open", "sam", "capture", "needs-you", "menu", "menu-off", "menu-status", "status", "logs", "uninstall"].includes(command ?? "")) {
    throw new Error("Usage: mission-control app install|open|menu|menu-off|status|logs|uninstall");
  }
  if (command === "logs") {
    if (!existsSync(log)) return "Mission Control has no service logs yet.";
    return execFileSync("/usr/bin/tail", ["-n", "100", log], COMMAND_OPTIONS).trimEnd();
  }
  if (!existsSync(config)) throw new Error("Install the macOS app with `mission-control app install` first.");
  const menuTarget = target + ".menu";
  const menuAgent = path.join(path.dirname(registration), LABEL + ".menu.plist");
  const menuBinary = path.join(contents, "MacOS", "mission-menu");
  if (command === "menu") {
    if (existsSync(menuAgent)) throw Error("Menu already installed. Run mission-control app menu-off before reinstalling.");
    const node = await nodePath();
    const entry = path.join(packageRoot, "dist", "server.js");
    const source = path.join(packageRoot, "bin", "menu.swift");
    await Promise.all([access(entry, constants.R_OK), access(source, constants.R_OK)]);
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/swiftc", [source, path.join(packageRoot, "bin", "menu-shortcuts.swift"), "-o", menuBinary],
        { timeout: 120_000 }, error => error ? reject(error) : resolve());
    });
    await writeFile(menuAgent, plist({
      Label: string(LABEL + ".menu"),
      ProgramArguments: `<array>${string(menuBinary)}${string(node)}${string(entry)}</array>`,
      RunAtLoad: "<true/>"
    }), { flag: "wx", mode: 0o600 });
    try {
      launchctl("bootstrap", domain, menuAgent);
    } catch (error) {
      await rm(menuAgent, { force: true });
      await rm(menuBinary, { force: true });
      throw error;
    }
    return "Mission Control menu enabled. Choose a Sam shortcut in the menu.";
  }
  if (command === "uninstall" || command === "menu-off") {
    if (existsSync(menuAgent)) {
      if (loaded(menuTarget)) launchctl("bootout", menuTarget);
      await rm(menuAgent, { force: true });
    }
    await rm(menuBinary, { force: true });
    if (command === "menu-off") return "Mission Control menu disabled.";
  }
  if (command === "uninstall") {
    launchctl("print", domain);
    if (loaded(target)) launchctl("bootout", target);
    await rm(registration, { force: true });
    await rm(app, { recursive: true, force: true });
    return "Removed the Mission Control app and login service. Your Mission Control data is still available.";
  }
  if (command === "status") {
    return loaded(target) ? launchctl("print", target) : "The Mission Control service is installed and stopped.";
  }

  const { root: registeredRoot, port } = JSON.parse(await readFile(config, "utf8")) as { root: string; port: number };
  await upgradeMacLauncher(registeredRoot, packageRoot);
  if (command === "menu-status") {
    const info = await readRunningServerInfo(registeredRoot);
    if (!info || info.host !== "127.0.0.1" || info.port !== port) return "offline";
    const { pollMenuAttention } = await import("./menu-poll.ts");
    return pollMenuAttention(registeredRoot, port);
  }
  if (!loaded(target)) launchctl("bootstrap", domain, registration);
  await startService(target, registeredRoot, port);
  const file = launchFile(registeredRoot);
  const destination = command === "sam" || command === "capture" || command === "needs-you" ? pathToFileURL(file).href + "#" + command : file;
  execFileSync("/usr/bin/open", [destination], COMMAND_OPTIONS);
  return "";
}
