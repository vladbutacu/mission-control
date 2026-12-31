import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recoverSwitch } from "./update-switch.mjs";

export function startSwitchWatcher({ ownerPid, installation, journal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), String(ownerPid), installation, journal], {
      detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"]
    });
    const timer = setTimeout(() => { child.kill(); reject(Error("watcher_failed")); }, 5000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", () => { clearTimeout(timer); reject(Error("watcher_failed")); });
    child.once("message", message => {
      clearTimeout(timer);
      if (message !== "ready") { child.kill(); reject(Error("watcher_failed")); return; }
      child.removeAllListeners("exit");
      child.disconnect();
      child.unref();
      resolve(() => { try { child.kill(); } catch { /* already stopped */ } });
    });
  });
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , pid, installation, journal] = process.argv;
  const owner = Number(pid);
  if (!Number.isSafeInteger(owner) || owner <= 0 || !installation || !journal) process.exit(1);
  process.send("ready");
  setInterval(() => {
    try { process.kill(owner, 0); return; } catch (error) { if (error.code !== "ESRCH") return; }
    try { recoverSwitch(journal, installation); } finally {
      rmSync(path.join(installation + ".updating", String(owner)), { force: true });
    }
    process.exit(0);
  }, 100);
}
