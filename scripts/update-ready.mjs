import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { readAttempt } from "./update-record.mjs";

export function readyPath(root) {
  return path.join(root, ".mission-control", "update-ready.json");
}
export function publishReady(root, version, pid, port) {
  const attempt = readAttempt(root);
  if (!attempt || attempt.stage !== "starting" || attempt.result !== null || version !== attempt.to) return;
  const file = readyPath(root);
  const temp = file + "." + randomUUID();
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify({ id: attempt.id, version, pid, port }), { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } catch {
    try { unlinkSync(temp); } catch { /* no temporary file */ }
    console.warn("Mission Control is running but could not report readiness to the updater.");
  }
}
export function readReady(root) {
  try { return JSON.parse(readFileSync(readyPath(root), "utf8")); } catch { return null; }
}
