import { spawn, execFileSync } from "node:child_process";
import { readFileSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startHandoff } from "./update-handoff.mjs";
import { readAttempt } from "./update-record.mjs";
import { verifiedInstallation } from "./update-installation.mjs";
import { startSwitchWatcher } from "./update-watch.mjs";
import { readReady } from "./update-ready.mjs";
import { switchJournal, switchInstallation, recoverSwitch, markStartup, finishSwitch } from "./update-switch.mjs";

const READY_MS = 120_000;
const FAILURE_MS = 30 * 60_000;

async function launch(original, root, port, env) {
  const childEnv = { ...env, HARNESS_ROOT: root, HARNESS_PACKAGE_ROOT: original, PORT: String(port) };
  for (const key of Object.keys(childEnv)) if (key.startsWith("MC_UPDATE_")) delete childEnv[key];
  if (env.MC_LAUNCHD_SERVICE) {
    if (!/^gui\/\d+\/io\.github\.vladbutacu\.mission-control$/.test(env.MC_LAUNCHD_SERVICE)) throw Error("startup_failed");
    execFileSync("/bin/launchctl", ["kickstart", env.MC_LAUNCHD_SERVICE], { timeout: 10000, stdio: "ignore" });
  } else {
    const child = spawn(process.execPath, [path.join(original, "dist", "server.js")], {
      detached: true, stdio: "ignore", env: childEnv
    });
    child.on("error", () => {});
    child.unref();
  }
}

export async function cutover({ root, id, original, candidate, target, env, update, log, timing = {} }) {
  const readyMs = timing.readyMs ?? READY_MS;
  const failureMs = timing.failureMs ?? FAILURE_MS;
  if (!verifiedInstallation(original, env.MC_UPDATE_PACKAGE)) throw Error("cutover_failed");
  const token = readFileSync(path.join(root, "data", "auth", "token"), "utf8");
  const infoPath = path.join(root, "data", "state", "server.json");
  const old = JSON.parse(readFileSync(infoPath, "utf8"));
  if (old.host !== "127.0.0.1" || !Number.isInteger(old.port)) throw Error("cutover_failed");
  const base = "http://127.0.0.1:" + old.port;
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const request = (url, options = {}) => fetch(url, { ...options, headers, signal: AbortSignal.timeout(3000) });
  let returnUrl = null;
  let handoff;
  let switched = false;
  let stopped = false;
  let stopWatcher;
  const journal = switchJournal(root);
  const guard = original + ".updating";
  const marker = path.join(guard, String(process.pid));
  const stages = {
    handoff: "Connecting this tab to the updater.",
    switching: "Switching to the new installation.",
    starting: "Starting Mission Control and checking readiness."
  };
  const failures = {
    handoff_failed: "This tab did not connect. The current app is still running.",
    cutover_failed: "The installation could not be switched. Reopen Mission Control to check its status.",
    startup_failed: "The new version did not become ready. Reopen Mission Control for recovery instructions.",
    owner_lost: "The updater stopped unexpectedly. Reopen Mission Control to check recovery."
  };
  const status = () => {
    const a = readAttempt(root);
    if (!a || a.id !== id) return { done: true, message: "The updater stopped. Reopen Mission Control to check recovery." };
    if (returnUrl) return { done: true, message: "Mission Control is ready.", returnUrl };
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(a.startedAt)) / 1000));
    const deadline = new Date(a.deadlineAt);
    const timing = "Elapsed: " + Math.floor(seconds / 60) + "m " + seconds % 60 + "s. " +
      (Number.isFinite(deadline.getTime()) ? "Deadline: " + deadline.toLocaleTimeString() + "." : "");
    if (a.result) return { done: true, timing, message: a.result === "ok"
      ? "Mission Control updated. Reopen it to return to your dashboard."
      : failures[a.diagnostic] ?? "The update stopped. Reopen Mission Control to check its status." };
    return { stage: a.stage, timing, message: stages[a.stage] ?? "Preparing the update." };
  };
  try {
    if (env.MC_UPDATE_MODE === "now") {
      handoff = await startHandoff({ capability: env.MC_UPDATE_CAPABILITY, status });
      const until = Date.now() + (timing.handoffMs ?? 60_000);
      update({ stage: "handoff", handoffPort: Number(new URL(handoff.origin).port), deadlineAt: new Date(until).toISOString() });
      while (!handoff.acknowledged() && Date.now() < until) {
        if (readAttempt(root)?.id !== id) throw Error("handoff_failed");
        await sleep(100);
      }
      if (!handoff.acknowledged()) throw Error("handoff_failed");
    } else if (env.MC_UPDATE_MODE !== "idle") throw Error("handoff_failed");
    // Block new startup before requesting shutdown. Existing startup claims must finish first.
    mkdirSync(guard, { recursive: true, mode: 0o700 });
    writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    const guardUntil = Date.now() + 10_000;
    while (readdirSync(guard).some(name => {
      if (!name.startsWith("start-")) return false;
      try { process.kill(Number(name.slice(6)), 0); return true; } catch { return false; }
    })) {
      if (Date.now() >= guardUntil) throw Error("cutover_failed");
      await sleep(100);
    }
    // Idle eligibility can change while preparation or handoff is in progress.
    while (true) {
      const stop = await request(base + "/api/update/cutover", { method: "POST", body: JSON.stringify({ id }) });
      if (stop.status === 409 && env.MC_UPDATE_MODE === "idle") {
        rmSync(marker, { force: true });
        await sleep(timing.idleMs ?? 15_000);
        mkdirSync(guard, { recursive: true, mode: 0o700 });
        writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
        continue;
      }
      if (!stop.ok) throw Error("cutover_failed");
      break;
    }
    const stopBy = Date.now() + 15_000;
    while (Date.now() < stopBy) {
      try { process.kill(old.pid, 0); } catch { stopped = true; break; }
      await sleep(100);
    }
    if (!stopped) throw Error("cutover_failed");
    update({ stage: "switching" });
    mkdirSync(guard, { recursive: true, mode: 0o700 });
    const manifest = JSON.parse(readFileSync(path.join(candidate, "package.json"), "utf8"));
    if (manifest.version !== target || (env.MC_UPDATE_PACKAGE && manifest.name !== env.MC_UPDATE_PACKAGE) ||
        !statSync(path.join(candidate, "dist", "server.js")).size) throw Error("cutover_failed");
    stopWatcher = await startSwitchWatcher({ ownerPid: process.pid, installation: original, journal });
    switchInstallation({ installation: original, candidate, journalPath: journal, target });
    markStartup(journal, original);
    switched = true;
    stopWatcher();
    stopWatcher = undefined;
    update({ stage: "starting", deadlineAt: new Date(Date.now() + readyMs).toISOString() });
    rmSync(marker, { force: true });
    await launch(original, root, old.port, env);
    const until = Date.now() + readyMs;
    let ready = false;
    while (Date.now() < until) {
      try {
        const signal = readReady(root);
        const info = JSON.parse(readFileSync(infoPath, "utf8"));
        if (signal?.id === id && signal.version === target && signal.pid !== old.pid &&
            signal.pid === info.pid && signal.port === old.port && info.port === old.port &&
            info.host === "127.0.0.1") {
          process.kill(signal.pid, 0);
          ready = true;
          break;
        }
      } catch { /* startup still in progress */ }
      await sleep(500);
    }
    if (!ready) throw Error("startup_failed");
    let cleaned = false;
    try { cleaned = finishSwitch(journal, original) !== false; } catch { /* healthy service remains available */ }
    if (handoff) {
      try {
        const response = await request(base + "/auth/update-proof", {
          method: "POST", body: JSON.stringify({ id, route: env.MC_UPDATE_ROUTE ?? "/" })
        });
        if (!response.ok) throw Error();
        const data = await response.json();
        if (typeof data.url !== "string" || !data.url.startsWith(base + "/auth/update#")) throw Error();
        returnUrl = data.url;
      } catch {
        update({ stage: "finished", result: "ok", diagnostic: "return_failed" });
        log("return_failed");
        await sleep(failureMs);
        return;
      }
    }
    update({ stage: "finished", result: "ok", diagnostic: cleaned ? null : "retired_cleanup_failed" });
    log(cleaned ? "updated" : "retired_cleanup_failed");
    if (handoff) await sleep(timing.successMs ?? 60_000);
  } catch (error) {
    if (!switched && existsSync(journal)) {
      try { recoverSwitch(journal, original); } catch { /* retain journal for startup recovery */ }
    }
    stopWatcher?.();
    rmSync(marker, { force: true });
    if (stopped && !switched) {
      try { await launch(original, root, old.port, env); } catch { /* record failure below */ }
    }
    const code = ["handoff_failed", "idle_busy", "cutover_failed", "startup_failed"].includes(error.message) ? error.message : "cutover_failed";
    try { update({ stage: "finished", result: "failed", diagnostic: code }); log(code); } catch { /* owner lost */ }
    if (handoff) await sleep(failureMs);
    throw error;
  } finally {
    stopWatcher?.();
    rmSync(marker, { force: true });
    handoff?.close();
  }
}
