import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const INSTALL_MS = 20 * 60_000;
export const recordPath = root => path.join(root, ".mission-control", "update-attempt.json");
const lockPath = installation => path.resolve(installation) + ".update-lock";
export function readAttempt(root) {
  try { return JSON.parse(readFileSync(recordPath(root), "utf8")); } catch { return null; }
}
function save(root, attempt) {
  const file = recordPath(root);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(attempt), { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}
export function buildPath(root, id, token) {
  if (!/^[0-9a-f-]{36}$/.test(id ?? "") || !/^[0-9a-f-]{36}$/.test(token ?? "")) throw Error("invalid_build");
  return path.join(root, ".mission-control", "update-build-" + id + "-" + token + ".json");
}
export function readBuild(root, id, token) {
  try { return JSON.parse(readFileSync(buildPath(root, id, token), "utf8")); } catch { return null; }
}
export function writeBuild(root, id, token, state) {
  const file = buildPath(root, id, token);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify({ state }), { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}
function buildSettled(root, attempt) {
  return !attempt.buildToken || readBuild(root, attempt.id, attempt.buildToken)?.state === "done";
}
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
function release(installation, id) {
  const lock = lockPath(installation);
  try {
    const owner = readdirSync(lock).find(name => name.endsWith("-" + id) || name.includes("-" + id + ".fence-"));
    if (owner) unlinkSync(path.join(lock, owner));
    rmdirSync(lock);
  } catch { /* another process may have reconciled it */ }
}
function recoverLock(installation) {
  const lock = lockPath(installation);
  try {
    const owners = readdirSync(lock);
    if (!owners.length) {
      if (Date.now() - statSync(lock).mtimeMs >= 30_000) rmdirSync(lock);
      return;
    }
    const owner = owners[0];
    const root = readFileSync(path.join(lock, owner), "utf8");
    const attempt = readAttempt(root);
    if (attempt && owner.includes("-" + attempt.id)) {
      if (attempt.result !== null) {
        if (buildSettled(root, attempt)) reconcileAttempt(root);
        return;
      }
      if (!alive(attempt.ownerPid)) reconcileAttempt(root);
      return;
    }
    const pid = Number(owner.split("-")[0]);
    if (alive(pid)) return;
    unlinkSync(path.join(lock, owner));
    rmdirSync(lock);
  } catch { /* missing or concurrently reconciled */ }
}
export function reconcileAttempt(root) {
  const a = readAttempt(root);
  if (!a) return null;
  if (a.result !== null) {
    if (!buildSettled(root, a)) return a;
    if (a.buildToken || a.diagnostic === "cleanup_failed") {
      const settled = a.diagnostic === "cleanup_failed"
        ? { ...a, result: "interrupted", diagnostic: "owner_lost" } : { ...a };
      delete settled.buildToken;
      save(root, settled);
      if (a.buildToken) {
        try { unlinkSync(buildPath(root, a.id, a.buildToken)); } catch { /* already removed */ }
      }
      if (a.installation) release(a.installation, a.id);
      return settled;
    }
    if (a.installation) release(a.installation, a.id);
    return a;
  }
  if (alive(a.ownerPid)) return a;
  const lock = lockPath(a.installation);
  let fence;
  try {
    const owner = readdirSync(lock).find(name => name === a.ownerPid + "-" + a.id ||
      name.includes("-" + a.id + ".fence-"));
    if (!owner || alive(Number(owner.split("-")[0]))) return a;
    fence = process.pid + "-" + a.id + ".fence-" + randomUUID();
    // Only the owner of the exact old marker can win against an updater transfer.
    renameSync(path.join(lock, owner), path.join(lock, fence));
  } catch { return readAttempt(root); }
  const settled = buildSettled(root, a);
  const interrupted = { ...a, stage: "finished", result: settled ? "interrupted" : "failed",
    diagnostic: settled ? "owner_lost" : "cleanup_failed", lastProgressAt: new Date().toISOString() };
  if (settled && a.buildToken) delete interrupted.buildToken;
  save(root, interrupted);
  if (settled) {
    try { unlinkSync(path.join(lock, fence)); rmdirSync(lock); } catch { /* already removed */ }
    if (a.buildToken) {
      try { unlinkSync(buildPath(root, a.id, a.buildToken)); } catch { /* already removed */ }
    }
  }
  return interrupted;
}
export function claimAttempt(root, from, to, mode, installation) {
  reconcileAttempt(root);
  mkdirSync(path.dirname(recordPath(root)), { recursive: true, mode: 0o700 });
  const lock = lockPath(installation);
  recoverLock(installation);
  try { mkdirSync(lock, { mode: 0o700 }); } catch (e) {
    if (e.code === "EEXIST") return null;
    throw e;
  }
  const id = randomUUID();
  const now = new Date().toISOString();
  const a = { id, installation, from, to, mode, stage: mode === "idle" ? "queued" : "preparing", result: null,
    ownerPid: process.pid, startedAt: now, heartbeatAt: now, lastProgressAt: now,
    deadlineAt: new Date(Date.now() + INSTALL_MS).toISOString(), diagnostic: null, candidate: null, progress: null };
  try {
    writeFileSync(path.join(lock, process.pid + "-" + id), root, { flag: "wx", mode: 0o600 });
    save(root, a);
  } catch (e) { release(installation, id); throw e; }
  return a;
}
export function transition(root, id, patch) {
  const a = readAttempt(root);
  if (!a || a.id !== id || a.result !== null) return null;
  if (patch.ownerPid && patch.ownerPid !== a.ownerPid) {
    if (a.stage !== "preparing" || patch.stage !== "installing") return null;
    const lock = lockPath(a.installation);
    try {
      const owner = path.join(lock, a.ownerPid + "-" + id);
      renameSync(owner, path.join(lock, patch.ownerPid + "-" + id));
    } catch { return null; }
  } else if (a.ownerPid !== process.pid) return null;
  const settled = buildSettled(root, a);
  if (patch.result != null && !settled && patch.diagnostic !== "cleanup_failed") return null;
  const next = { ...a, ...patch, heartbeatAt: new Date().toISOString() };
  if ((patch.stage && patch.stage !== a.stage) || (patch.progress && patch.progress !== a.progress)) next.lastProgressAt = next.heartbeatAt;
  if (next.result !== null && settled && a.buildToken) delete next.buildToken;
  save(root, next);
  if (next.result !== null && settled) {
    release(a.installation, id);
    if (a.buildToken) {
      try { unlinkSync(buildPath(root, id, a.buildToken)); } catch { /* already removed */ }
    }
  }
  return next;
}
