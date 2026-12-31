// Keep package imports behind the guard while npm replaces the installation.
import { mkdirSync, readdirSync, rmdirSync, statSync, utimesSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const directory = root + ".updating";
const marker = path.join(directory, "start-" + process.pid);

function updating() {
  let owners;
  try {
    owners = readdirSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  for (const owner of owners) {
    if (!/^[1-9]\d*$/.test(owner)) continue;
    const info = statSync(path.join(directory, owner), { throwIfNoEntry: false });
    if (!info || Date.now() - info.mtimeMs > 600_000) continue;
    try {
      process.kill(Number(owner), 0);
    } catch (error) {
      if (error.code === "ESRCH") continue;
    }
    return true;
  }
  return false;
}

let claimed = false;
function release() {
  if (!claimed) return;
  claimed = false;
  try {
    rmdirSync(marker);
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Could not release startup guard:", error.message);
  }
}

// Both sides announce themselves before checking for the other.
try {
  if (!mkdirSync(marker, { recursive: true })) utimesSync(marker, new Date(), new Date());
  claimed = true;
  process.once("exit", release);
} catch (error) {
  // Read-only package installs cannot self-update under this account.
  if (!["EACCES", "EROFS", "EPERM"].includes(error.code)) throw error;
}
try {
  if (updating()) {
    console.error("Mission Control update in progress. Try again when it finishes.");
    process.exitCode = 1;
  } else {
    const home = os.homedir();
    const defaultRoot = process.platform === "darwin" ? path.join(home, "Library", "Application Support", "mission-control")
      : process.platform === "win32" ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "mission-control")
      : path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "mission-control");
    const harness = process.env.HARNESS_ROOT || defaultRoot;
    const { assertStartupVersion, recoverSwitch, switchJournal } = await import(pathToFileURL(path.join(root, "scripts", "update-switch.mjs")).href);
    recoverSwitch(switchJournal(harness), root);
    assertStartupVersion(switchJournal(harness), root);
    await import(new URL("./server-main.js", import.meta.url).href);
  }
} finally {
  process.off("exit", release);
  release();
}
