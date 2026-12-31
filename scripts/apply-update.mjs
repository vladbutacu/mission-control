#!/usr/bin/env node
import { mkdtempSync, existsSync, rmSync, appendFileSync, mkdirSync, statSync, renameSync } from "node:fs";
import path from "node:path";
import { readAttempt, transition } from "./update-record.mjs";
import { prepareUpdate } from "./update-prepare.mjs";

const env = process.env;
const root = env.MC_UPDATE_HARNESS_ROOT;
const id = env.MC_UPDATE_ATTEMPT;
const packageName = env.MC_UPDATE_PACKAGE;
const target = env.MC_UPDATE_TARGET_VERSION;
const original = env.MC_UPDATE_ORIG_ROOT;

function log(code) {
  const dir = path.join(root, ".mission-control", "update-logs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, id + ".log");
  if (existsSync(file) && statSync(file).size >= 8192) return;
  appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), code }) + "\n", { mode: 0o600 });
}
function update(patch) {
  if (!transition(root, id, patch)) throw new Error("ownership_lost");
}
async function main() {
  if (!root || !id || !original || !/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(packageName ?? "") ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(target ?? "")) return;
  const attempt = readAttempt(root);
  if (!attempt || attempt.id !== id || attempt.result !== null || attempt.to !== target) return;
  update({ ownerPid: process.pid, stage: "installing" });
  log("installing");
  const heartbeat = setInterval(() => { try { update({}); } catch { /* ownership lost */ } }, 5000);
  let prefix;
  try {
    prefix = mkdtempSync(path.join(path.dirname(original), ".mc-update-"));
    const validate = await prepareUpdate({ prefix, packageName, target,
      deadline: Date.parse(attempt.deadlineAt), env, root, attemptId: id,
      registerBuild: buildToken => update({ buildToken }),
      progress: progress => { try { update({ progress }); } catch { /* ownership lost */ } } });
    update({ stage: "validating" });
    log("validating");
    const candidate = await validate();
    update({ stage: "prepared", candidate });
    log("prepared");
    const { cutover } = await import("./update-cutover.mjs");
    try { await cutover({ root, id, original, candidate, target, env, update, log }); }
    catch (error) {
      if (["handoff_failed", "idle_busy", "cutover_failed", "startup_failed"].includes(error.message)) throw error;
      throw new Error("cutover_failed");
    }
    rmSync(prefix, { recursive: true, force: true });
  } catch (error) {
    const allowed = ["install_deadline", "cleanup_failed", "install_failed", "invalid_version", "invalid_entry", "invalid_link", "invalid_candidate", "database_failed", "terminal_failed", "handoff_failed", "idle_busy", "cutover_failed", "startup_failed", "return_failed"];
    const code = allowed.includes(error.message) ? error.message : "prepare_failed";
    try {
      update({ stage: "finished", result: "failed", diagnostic: code });
      log(code);
    } catch { /* ownership lost */ }
    if (prefix && code === "cleanup_failed") {
      // Preserve the isolated tree when termination cannot be confirmed.
      try { renameSync(prefix, prefix + "-quarantine"); } catch { /* leave isolated */ }
    } else if (prefix) rmSync(prefix, { recursive: true, force: true });
  } finally { clearInterval(heartbeat); }
}
main().catch(() => { process.exitCode = 1; });
