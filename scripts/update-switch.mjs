import { closeSync, existsSync, fsyncSync, lstatSync, openSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function switchJournal(root) {
  return path.join(root, ".mission-control", "update-switch.json");
}
function sync(file) {
  if (process.platform === "win32" && lstatSync(file).isDirectory()) return;
  const fd = openSync(file, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function save(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  sync(temp);
  renameSync(temp, file);
  sync(path.dirname(file));
}
function directory(file) {
  const stat = lstatSync(file);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(file) !== file) throw Error("unsafe_switch_path");
}
function validate(value) {
  const { installation, candidate, retired, phase } = value;
  if (![installation, candidate, retired].every(p => typeof p === "string" && path.isAbsolute(p) && path.resolve(p) === p) ||
      retired !== installation + ".update-previous" ||
      !candidate.startsWith(path.dirname(installation) + path.sep + ".mc-update-") ||
      candidate === installation || !["moving", "switched", "startup", "repairing"].includes(phase)) throw Error("unsafe_switch_path");
  if (value.failed !== undefined && value.failed !== installation + ".update-failed") throw Error("unsafe_switch_path");
  if (phase === "repairing" && (!value.failed || (typeof value.repairCandidate !== "string" ||
      path.resolve(value.repairCandidate) !== value.repairCandidate ||
      !value.repairCandidate.startsWith(path.dirname(installation) + path.sep + ".mc-update-") ||
      value.repairCandidate === installation || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.repairTarget)))) throw Error("unsafe_switch_path");
  directory(path.dirname(installation));
  for (const p of [installation, candidate, retired, ...(value.failed ? [value.failed] : []), ...(phase === "repairing" ? [value.repairCandidate] : [])]) if (existsSync(p)) directory(p);
  return value;
}
function read(file, installation) {
  if (!existsSync(file)) return null;
  if (!lstatSync(file).isFile()) throw Error("unsafe_switch_journal");
  const journal = validate(JSON.parse(readFileSync(file, "utf8")));
  if (!installation || journal.installation !== installation) throw Error("unexpected_installation");
  return journal;
}
function parseVersion(value) {
  if (typeof value !== "string") throw Error("unknown_startup_version");
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match) throw Error("unknown_startup_version");
  const pre = match[4]?.split(".") ?? [];
  if (pre.some(part => /^0\d+$/.test(part))) throw Error("unknown_startup_version");
  return { release: match.slice(1, 4).map(BigInt), pre };
}
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let i = 0; i < 3; i++) {
    if (a.release[i] !== b.release[i]) return a.release[i] > b.release[i] ? 1 : -1;
  }
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return BigInt(x) > BigInt(y) ? 1 : -1;
    if (nx !== ny) return nx ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}
export function assertStartupVersion(file, installation) {
  const journal = read(file, installation);
  if (!journal || journal.phase !== "startup") return;
  const manifest = JSON.parse(readFileSync(path.join(installation, "package.json"), "utf8"));
  if (compareVersions(manifest.version, journal.target) < 0) throw Error("startup_version_below_target");
}
export function switchInstallation({ installation, candidate, journalPath, target }) {
  const retired = installation + ".update-previous";
  const journal = validate({ installation, candidate, retired, phase: "moving", target });
  directory(installation);
  directory(candidate);
  if (existsSync(journalPath) || existsSync(retired)) throw Error("switch_pending");
  save(journalPath, journal);
  renameSync(installation, retired);
  sync(path.dirname(installation));
  renameSync(candidate, installation);
  sync(path.dirname(installation));
  sync(path.dirname(candidate));
  save(journalPath, { ...journal, phase: "switched" });
}
export function recoverSwitch(file, expectedInstallation) {
  const journal = read(file, expectedInstallation);
  if (!journal) return;
  const { installation, candidate, retired, phase } = journal;
  if (phase === "repairing") {
    const failed = installation + ".update-failed";
    if (!existsSync(installation) && existsSync(failed)) {
      renameSync(failed, installation);
      sync(path.dirname(installation));
    } else if (existsSync(installation) && existsSync(failed) && !existsSync(journal.repairCandidate)) {
      const { repairCandidate, repairTarget, ...rest } = journal;
      save(file, { ...rest, phase: "startup", target: repairTarget });
      return;
    } else if (existsSync(failed)) throw Error("ambiguous_switch");
    directory(installation);
    const { repairCandidate, repairTarget, ...rest } = journal;
    const { failed: unusedFailed, ...original } = rest;
    save(file, { ...original, phase: "startup" });
    return;
  }
  if (phase === "startup") {
    // Startup may have begun even if the package was subsequently lost.
    if (existsSync(installation)) directory(installation);
    return;
  }
  if (existsSync(retired)) {
    if (existsSync(installation)) {
      if (existsSync(candidate)) throw Error("ambiguous_switch");
      renameSync(installation, candidate);
    }
    renameSync(retired, installation);
  }
  directory(installation);
  rmSync(file);
}
export function restoreForward(file, installation, candidate, target) {
  const journal = read(file, installation);
  if (!journal || journal.phase !== "startup" || existsSync(installation) ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(target)) throw Error("invalid_switch");
  validate({ ...journal, phase: "repairing", failed: installation + ".update-failed",
    repairCandidate: candidate, repairTarget: target });
  directory(candidate);
  // Persist the target before moving the only forward replacement into place.
  save(file, { ...journal, target });
  renameSync(candidate, installation);
  sync(path.dirname(installation));
  sync(path.dirname(candidate));
}
export function repairForward(file, installation, candidate, target) {
  const journal = read(file, installation);
  if (!journal || journal.phase !== "startup") throw Error("invalid_switch");
  const failed = installation + ".update-failed";
  if (existsSync(failed)) throw Error("switch_pending");
  const repairing = validate({ ...journal, phase: "repairing", failed, repairCandidate: candidate, repairTarget: target });
  directory(installation);
  directory(candidate);
  save(file, repairing);
  renameSync(installation, failed);
  sync(path.dirname(installation));
  renameSync(candidate, installation);
  sync(path.dirname(installation));
  sync(path.dirname(candidate));
  save(file, { ...journal, phase: "startup", target, failed });
}
export function markStartup(file, installation) {
  const journal = read(file, installation);
  if (!journal || journal.phase !== "switched") throw Error("invalid_switch");
  directory(journal.installation);
  save(file, { ...journal, phase: "startup" });
}
export function finishSwitch(file, installation, remove = rmSync) {
  const journal = read(file, installation);
  if (!journal) return;
  if (journal.phase !== "startup") throw Error("invalid_switch");
  directory(journal.installation);
  try {
    remove(journal.retired, { recursive: true, force: true });
    if (journal.failed) remove(journal.failed, { recursive: true, force: true });
    rmSync(file);
    return true;
  } catch {
    // Cleanup must never prevent a healthy replacement from serving.
    try { save(file, { ...journal, cleanup: "failed" }); } catch { /* retain the original journal */ }
    return false;
  }
}

export function completeStartup(file, installation, version, remove = rmSync) {
  try {
    const journal = read(file, installation);
    if (journal?.phase === "startup" && compareVersions(version, journal.target) >= 0) return finishSwitch(file, installation, remove);
    return null;
  } catch { return false; }
}

export function switchDiagnostic(file, installation) {
  try {
    const journal = read(file, installation);
    return journal ? (journal.cleanup === "failed" ? "retired_cleanup_failed" : "switch_pending") : null;
  } catch { return "switch_pending"; }
}
