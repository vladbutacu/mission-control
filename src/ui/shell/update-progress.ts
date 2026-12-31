import type { UpdateAttempt } from "../../../scripts/update-record.mjs";

const progressLabels: Record<string, string> = {
  database_build: "Building database",
  terminal_build: "Building terminal"
};

const reasons: Record<string, string> = {
  install_deadline: "The npm installation timed out. The running version is still available.",
  install_failed: "npm could not install the update.",
  cleanup_failed: "Installer cleanup could not be confirmed. Check the log before retrying.",
  invalid_version: "The downloaded package has the wrong version.",
  invalid_entry: "The downloaded package failed its entry point check.",
  invalid_link: "The downloaded package has an invalid command link.",
  invalid_candidate: "The downloaded package could not be validated.",
  database_failed: "The database check failed.",
  terminal_failed: "The terminal check failed.",
  owner_lost: "The updater stopped before preparation finished.",
  helper_lost: "The updater stopped before preparation finished.",
  spawn_failed: "The updater could not start.",
  cancelled: "The queued update was cancelled.",
  prepare_failed: "Update preparation failed.",
  handoff_failed: "The update page did not connect. The current app is still running.",
  cutover_failed: "The update could not switch installations.",
  startup_failed: "The new version did not become ready. Reopen Mission Control for recovery.",
  return_failed: "Mission Control updated. Reopen it to return to your dashboard."
};

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

export function updateProgress(attempt: UpdateAttempt, now = Date.now(), root = "") {
  const active = attempt.result === null;
  const labels = {
    queued: "Waiting for the system to become idle",
    preparing: "Preparing update",
    installing: progressLabels[attempt.progress ?? ""] ?? "Installing with npm",
    validating: "Validating the installation",
    prepared: "Update prepared",
    handoff: "Waiting for the update page",
    switching: "Switching installations",
    starting: "Starting Mission Control",
    finished: attempt.result === "ok" ? "Update completed" : "Update finished"
  };
  const activity = progressLabels[attempt.progress ?? ""] ?? null;
  const failure = reasons[attempt.diagnostic ?? ""] ?? "Update preparation was interrupted.";
  const label = attempt.result === "failed" || attempt.result === "interrupted"
    ? `Update to ${attempt.to} failed. ${failure}${activity ? ` Last activity: ${activity.toLowerCase()}.` : ""}`
    : labels[attempt.stage];
  const elapsed = duration((active ? now : Date.parse(attempt.lastProgressAt)) - Date.parse(attempt.startedAt));
  const deadline = new Date(attempt.deadlineAt);
  const last = duration(now - Date.parse(attempt.lastProgressAt));
  const loggedFailures = new Set(["install_deadline", "install_failed", "cleanup_failed", "invalid_version",
    "invalid_entry", "invalid_link", "invalid_candidate", "database_failed", "terminal_failed", "prepare_failed"]);
  const hasLog = attempt.stage === "installing" || attempt.stage === "validating" ||
    attempt.stage === "prepared" || loggedFailures.has(attempt.diagnostic ?? "");
  const log = hasLog && /^[a-zA-Z0-9-]{1,80}$/.test(attempt.id)
    ? `${root.replace(/[\\/]$/, "")}${root ? "/" : ""}.mission-control/update-logs/${attempt.id}.log` : "";
  const timing = active
    ? `Elapsed: ${elapsed}. Last confirmed activity: ${last} ago. ${attempt.stage === "queued" ? "Deadline starts when installation begins." : `Deadline: ${deadline.toLocaleTimeString()}.`}`
    : `Elapsed: ${elapsed}.`;
  const diagnostic = Object.hasOwn(reasons, attempt.diagnostic ?? "") ? attempt.diagnostic : "unknown";
  const safeVersion = (v: string) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v) ? v : "unknown";
  const details = [
    `Mission Control update: ${safeVersion(attempt.from)} to ${safeVersion(attempt.to)}`,
    `Stage: ${Object.hasOwn(labels, attempt.stage) ? attempt.stage : "unknown"}`,
    `Diagnostic: ${diagnostic}`,
    `Last activity: ${activity ?? "unknown"}`,
    `Elapsed: ${elapsed}`,
    ...(Number.isFinite(Date.parse(attempt.lastProgressAt)) ? [`Last progress: ${new Date(attempt.lastProgressAt).toISOString()}`] : []),
    ...(log ? [`Log: .mission-control/update-logs/${attempt.id}.log (relative to Mission Control root)`] : [])
  ].join("\n");
  return { active, label, timing, log, details, failed: attempt.result === "failed" || attempt.result === "interrupted" };
}

export async function copyUpdateDiagnostics(details: string): Promise<void> {
  await navigator.clipboard.writeText(details);
}
