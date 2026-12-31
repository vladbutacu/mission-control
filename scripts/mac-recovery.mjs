import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, statSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { claimAttempt, readAttempt, readBuild, writeBuild, reconcileAttempt, transition } from "./update-record.mjs";
import { prepareUpdate } from "./update-prepare.mjs";
import { compareVersions, recoverSwitch, switchJournal, switchInstallation, markStartup, finishSwitch, repairForward, restoreForward } from "./update-switch.mjs";

const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const packageName = "@vladbutacu/mission-control";

function dialog(message, confirm = false) {
  const script = confirm
    ? 'on run argv\ntry\ndisplay dialog (item 1 of argv) with title "Mission Control" buttons {"Cancel", "Reinstall"} default button "Cancel" cancel button "Cancel"\nreturn "yes"\non error\nreturn "no"\nend try\nend run'
    : 'on run argv\ndisplay alert "Mission Control" message (item 1 of argv)\nend run';
  try {
    const result = execFileSync("/usr/bin/osascript", ["-e", script, message], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return result.trim() === "yes";
  } catch { return false; }
}

function checkLayout(installation) {
  const suffix = path.join("lib", "node_modules", packageName);
  if (!path.isAbsolute(installation) || path.resolve(installation) !== installation ||
      !installation.endsWith(path.sep + suffix) || installation.split(path.sep).includes("_npx")) throw Error("unsafe_installation");
  const prefix = installation.slice(0, -suffix.length - 1);
  const link = path.join(prefix, "bin", "mission-control");
  let parent = path.dirname(installation);
  while (!existsSync(parent)) parent = path.dirname(parent);
  if (realpathSync(parent) !== parent || !lstatSync(link).isSymbolicLink() ||
      path.resolve(path.dirname(link), readlinkSync(link)) !== path.join(installation, "bin", "mc.js")) throw Error("unsafe_installation");
  return prefix;
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

function activeGuard(installation) {
  const guard = installation + ".updating";
  if (!existsSync(guard)) return false;
  return readdirSync(guard).some(name => {
    const match = /^(?:start-)?([1-9]\d*)$/.exec(name);
    return match && alive(Number(match[1]));
  });
}

function lockAttempt(installation) {
  try {
    const lock = installation + ".update-lock";
    const owners = readdirSync(lock);
    if (owners.length !== 1) return null;
    const root = readFileSync(path.join(lock, owners[0]), "utf8");
    if (!path.isAbsolute(root)) return null;
    const attempt = readAttempt(root);
    if (!attempt || attempt.installation !== installation || !owners[0].includes("-" + attempt.id)) return null;
    return { root, attempt };
  } catch { return null; }
}

function blockedBuild(installation) {
  const owned = lockAttempt(installation);
  if (!owned?.attempt.buildToken) return null;
  const { root, attempt } = owned;
  if (readBuild(root, attempt.id, attempt.buildToken)?.state === "done") return null;
  return attempt.diagnostic === "cleanup_failed" || !alive(attempt.ownerPid) ? owned : null;
}

function buildWarning(owned) {
  const location = owned.attempt.candidate ? "\nIsolated build: " + owned.attempt.candidate : "";
  return "Build cleanup could not be confirmed. Verify the build processes have exited before removing the update lock or retrying." + location;
}

function reclaimLock(installation) {
  const lock = installation + ".update-lock";
  if (!existsSync(lock)) return;
  const owned = lockAttempt(installation);
  if (owned) {
    reconcileAttempt(owned.root);
    if (existsSync(lock)) return;
  }
  if (!existsSync(lock)) return;
  const owners = readdirSync(lock);
  if (!owners.length) {
    if (Date.now() - statSync(lock).mtimeMs > 30_000) {
      try { rmdirSync(lock); } catch {}
    }
    return;
  }
  if (owners.length !== 1) return;
  const match = /^([1-9]\d*)-(?:launcher|[0-9a-f-]{36}(?:\.fence-[0-9a-f-]{36})?)$/.exec(owners[0]);
  if (!match || alive(Number(match[1]))) return;
  try {
    unlinkSync(path.join(lock, owners[0]));
    rmdirSync(lock);
  } catch {}
}

function acquire(installation) {
  if (activeGuard(installation)) throw Error("update_busy");
  reclaimLock(installation);
  const lock = installation + ".update-lock";
  mkdirSync(lock, { mode: 0o700 });
  const owner = path.join(lock, process.pid + "-launcher");
  try { writeFileSync(owner, "", { flag: "wx", mode: 0o600 }); }
  catch (error) { rmdirSync(lock); throw error; }
  const guard = installation + ".updating";
  mkdirSync(guard, { recursive: true, mode: 0o700 });
  const marker = path.join(guard, String(process.pid));
  try { writeFileSync(marker, "", { flag: "wx", mode: 0o600 }); }
  catch (error) { unlinkSync(owner); rmdirSync(lock); throw error; }
  return () => {
    rmSync(marker, { force: true });
    rmSync(owner, { force: true });
    try { rmdirSync(lock); } catch {}
  };
}

function preparationOwned(root, installation) {
  if (activeGuard(installation) || existsSync(switchJournal(root))) return false;
  const attempt = readAttempt(root);
  if (!attempt || attempt.installation !== installation || attempt.result !== null || !alive(attempt.ownerPid) ||
      !["queued", "preparing", "installing", "validating", "prepared"].includes(attempt.stage)) return false;
  try {
    const owners = readdirSync(installation + ".update-lock");
    return owners.length === 1 && owners[0] === attempt.ownerPid + "-" + attempt.id;
  } catch { return false; }
}

async function healthyService(root) {
  if (!runningService(root)) return false;
  try {
    const info = JSON.parse(readFileSync(path.join(root, "data", "state", "server.json"), "utf8"));
    if (info.host !== "127.0.0.1" || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535) return false;
    const token = readFileSync(path.join(root, "data", "auth", "token"), "utf8");
    const response = await fetch("http://127.0.0.1:" + info.port + "/api/version", {
      headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(3000)
    });
    return response.ok;
  } catch { return false; }
}

async function canOpenDuringPreparation(root, installation) {
  return preparationOwned(root, installation) && await healthyService(root) && preparationOwned(root, installation);
}

function runningService(root) {
  try {
    const info = JSON.parse(readFileSync(path.join(root, "data", "state", "server.json"), "utf8"));
    return alive(info.pid);
  } catch { return false; }
}

function readDiagnostic(root, installation, configuredVersion) {
  let attempt, journal, manifest;
  try { manifest = JSON.parse(readFileSync(path.join(installation, "package.json"), "utf8")); } catch {}
  try { attempt = JSON.parse(readFileSync(path.join(root, ".mission-control", "update-attempt.json"), "utf8")); } catch {}
  try { journal = JSON.parse(readFileSync(switchJournal(root), "utf8")); } catch {}
  const versions = [configuredVersion, manifest?.name === packageName ? manifest.version : null,
    attempt?.installation === installation ? attempt.to : null,
    journal?.installation === installation && ["startup", "repairing"].includes(journal.phase) ? journal.target : null,
    journal?.installation === installation && journal.phase === "repairing" ? journal.repairTarget : null
  ].filter(v => typeof v === "string" && versionPattern.test(v));
  const target = versions.sort(compareVersions).at(-1);
  const code = typeof attempt?.diagnostic === "string" && /^[a-z_]{1,60}$/.test(attempt.diagnostic)
    ? attempt.diagnostic : "startup_unavailable";
  return { target, code };
}

function safeToOpen(root, installation) {
  try {
    const journal = JSON.parse(readFileSync(switchJournal(root), "utf8"));
    if (journal.installation !== installation || !["startup", "repairing"].includes(journal.phase)) return true;
    const manifest = JSON.parse(readFileSync(path.join(installation, "package.json"), "utf8"));
    return manifest.name === packageName && versionPattern.test(manifest.version ?? "") &&
      versionPattern.test(journal.target ?? "") && compareVersions(manifest.version, journal.target) >= 0;
  } catch {
    return !existsSync(switchJournal(root));
  }
}

export async function recoverMacApp(config, actions = {}) {
  const { root, packageRoot: installation, port, version } = config;
  const confirm = actions.confirm ?? (message => dialog(message, true));
  const alert = actions.alert ?? (message => dialog(message));
  const open = actions.open ?? (() => spawnSync(process.execPath, [path.join(installation, "dist", "server.js"), "app", "open"], {
    stdio: "ignore", env: { ...process.env, HARNESS_ROOT: root, HARNESS_PACKAGE_ROOT: installation, PORT: String(port) }, timeout: 45000
  }).status === 0);
  let prefix;
  try {
    prefix = checkLayout(installation);
  } catch {
    // Non-global installs can still open normally, without offering package replacement.
    if (existsSync(path.join(installation, "dist", "server.js")) && safeToOpen(root, installation) && await open()) return true;
    await alert("Mission Control could not start. Reinstall the macOS app from a global npm installation.");
    return false;
  }
  try {
    // Reconcile the attempt while its dead owner marker still exists.
    reconcileAttempt(root);
    reclaimLock(installation);
    const blocked = blockedBuild(installation);
    if (blocked) {
      if (!activeGuard(installation) && !existsSync(switchJournal(root)) &&
          existsSync(path.join(installation, "dist", "server.js")) && safeToOpen(root, installation) &&
          await healthyService(root) && await open()) return true;
      await alert(buildWarning(blocked));
      return false;
    }
    if (activeGuard(installation) || existsSync(installation + ".update-lock")) {
      // The active package remains untouched until cutover claims the startup guard.
      if (await canOpenDuringPreparation(root, installation) &&
          existsSync(path.join(installation, "dist", "server.js")) && await open()) return true;
      await alert("Mission Control is updating. Try opening it again when the update finishes.");
      return false;
    }
    const journal = switchJournal(root);
    if (existsSync(journal)) {
      const release = acquire(installation);
      try { recoverSwitch(journal, installation); } finally { release(); }
    }
    if (existsSync(path.join(installation, "dist", "server.js")) && safeToOpen(root, installation) && await open()) return true;
  } catch { /* recovery can still be offered for a missing package */ }
  const { target, code } = readDiagnostic(root, installation, version);
  const detail = `Mission Control could not start. Diagnostic: ${code}.\nLocal update records: ${path.join(root, ".mission-control")}`;
  if (!prefix || !versionPattern.test(target ?? "")) {
    await alert(detail + "\nCheck the installation and reinstall Mission Control with npm.");
    return false;
  }
  if (!await confirm(detail + `\nReinstall version ${target}? Your Mission Control data will be preserved.`)) return false;
  let stage, release, repair, repairRoot, diagnostic = "prepare_failed", result = "failed";
  try {
    // Recheck the journal and layout after the user has made the decision.
    checkLayout(installation);
    mkdirSync(path.dirname(installation), { recursive: true, mode: 0o755 });
    checkLayout(installation);
    if (activeGuard(installation)) throw Error("update_busy");
    repairRoot = path.join(root, ".mission-control", "launcher-repair");
    repair = claimAttempt(repairRoot, version, target, "now", installation);
    if (!repair) throw Error("update_busy");
    // The guard blocks server startup while the confirmed repair moves directories.
    const guard = installation + ".updating";
    mkdirSync(guard, { recursive: true, mode: 0o700 });
    const marker = path.join(guard, String(process.pid));
    writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    release = () => rmSync(marker, { force: true });
    const guardDeadline = Date.now() + 10_000;
    while (readdirSync(guard).some(name => /^start-[1-9]\d*$/.test(name) && alive(Number(name.slice(6))))) {
      if (Date.now() >= guardDeadline) throw Error("update_busy");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (readDiagnostic(root, installation, version).target !== target) throw Error("target_changed");
    const journal = switchJournal(root);
    recoverSwitch(journal, installation);
    if (runningService(root)) throw Error("update_busy");
    stage = mkdtempSync(path.join(path.dirname(installation), ".mc-update-"));
    transition(repairRoot, repair.id, { stage: "installing", candidate: stage });
    const validate = await (actions.prepare ?? prepareUpdate)({ prefix: stage, packageName, target,
      root: repairRoot, attemptId: repair.id,
      registerBuild: buildToken => {
        if (!transition(repairRoot, repair.id, { buildToken })) throw Error("ownership_lost");
      },
      deadline: Date.now() + 20 * 60_000, env: {
        ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin")
      } });
    const candidate = await validate();
    if (runningService(root)) throw Error("update_busy");
    if (existsSync(installation)) {
      if (existsSync(journal)) repairForward(journal, installation, candidate, target);
      else {
        switchInstallation({ installation, candidate, journalPath: journal, target });
        markStartup(journal, installation);
      }
    } else if (existsSync(journal)) {
      restoreForward(journal, installation, candidate, target);
    } else {
      renameSync(candidate, installation);
    }
    release();
    release = undefined;
    if (await open()) {
      if (existsSync(journal)) finishSwitch(journal, installation);
      result = "ok";
      diagnostic = null;
      return true;
    }
  } catch (error) {
    if (error?.message === "cleanup_failed") {
      diagnostic = "cleanup_failed";
      if (repair) {
        const current = readAttempt(repairRoot);
        if (!current?.buildToken || readBuild(repairRoot, repair.id, current.buildToken)?.state === "done") {
          const buildToken = randomUUID();
          writeBuild(repairRoot, repair.id, buildToken, "blocked");
          transition(repairRoot, repair.id, { buildToken });
        }
      }
      if (stage) {
        const quarantine = stage + "-quarantine";
        try { renameSync(stage, quarantine); stage = quarantine; } catch {}
        if (repair) transition(repairRoot, repair.id, { candidate: stage });
        stage = undefined;
      }
    }
    // Restore only the forward binary if power was lost during a repair move.
    if (release) {
      try { recoverSwitch(switchJournal(root), installation); } catch { stage = undefined; }
    }
  } finally {
    release?.();
    if (repair) transition(repairRoot, repair.id, { stage: "finished", result, diagnostic });
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
  await alert(diagnostic === "cleanup_failed" && repair ? buildWarning({ attempt: readAttempt(repairRoot) ?? repair })
    : detail + "\nRepair or startup failed. Check the service log before trying again.");
  return false;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
    if (!await recoverMacApp(config)) process.exitCode = 1;
  } catch {
    dialog("Mission Control recovery could not read the app configuration.");
    process.exitCode = 1;
  }
}
