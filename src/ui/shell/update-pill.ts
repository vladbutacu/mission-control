import { api, DashboardLoginRequired } from "@ui/data/api.js";
import { $, escapeHtml } from "@ui/shell/dom.js";
import { bindDialogDismiss } from "@ui/overlays/dialog.js";
import { toast } from "@ui/overlays/toast.js";
import { icon } from "@ui/shell/icons.js";

interface UpdateOutcome {
  result: "ok" | "failed";
  from: string | null;
  to: string | null;
  at: string;
  message?: string;
}

export interface VersionStatus {
  installed: string | null;
  latest: string | null;
  behind: boolean;
  fetchedAt: string | null;
  canSelfUpdate: boolean;
  lastUpdate: UpdateOutcome | null;
}

/** Pure model the header pill renders from. Pinned by tests. */
export interface UpdatePillModel {
  visible: boolean;
  latest: string | null;
  canSelfUpdate: boolean;
}

export function updatePillModel(s: VersionStatus | null): UpdatePillModel {
  if (!s) return { visible: false, latest: null, canSelfUpdate: false };
  return { visible: s.behind, latest: s.latest, canSelfUpdate: s.canSelfUpdate };
}

let status: VersionStatus | null = null;
let pollTimer: number | null = null;
const POLL_MS = 10 * 60 * 1000;
const toastedAt = new Set<string>();

export function renderUpdatePill(): void {
  $("#updatePill")?.remove();
  const model = updatePillModel(status);
  if (!model.visible) return;
  const target = model.latest ? escapeHtml(model.latest) : "latest";
  $("#brandHome")?.insertAdjacentHTML("afterend", `<button class="update-pill" id="updatePill" type="button" title="A newer Mission Control is available" aria-label="Update Mission Control to version ${target}">
    ${icon("arrow-up", 12)}
    <span>Update to v${target}</span>
  </button>`);
  $("#updatePill")?.addEventListener("click", () => {
    if (status) openUpdateModal(status);
  });
}

function updateDialog(): HTMLDialogElement | null {
  return $("#updateDialog") as HTMLDialogElement | null;
}

function setModalStatus(message: string): void {
  const el = $("#updateModalStatus");
  if (!el) return;
  el.hidden = false;
  el.textContent = message;
}

export function openUpdateModal(s: VersionStatus): void {
  const dlg = updateDialog();
  if (!dlg) return;
  const from = escapeHtml(s.installed ?? "current");
  const to = escapeHtml(s.latest ?? "latest");
  const canNow = s.canSelfUpdate;
  const disabled = canNow ? "" : "disabled";
  dlg.innerHTML = `
    <div class="update-panel" role="dialog" aria-labelledby="updateTitle">
      <h2 id="updateTitle" class="update-title">Update Mission Control</h2>
      <p class="update-message">A newer version is available: <strong>${from}</strong> &rarr; <strong>${to}</strong>.</p>
      <p class="update-hint">Updating installs the new version and restarts the app.</p>
      <div class="update-actions">
        <button class="btn btn-ghost" type="button" id="updateCancel">Not now</button>
        <button class="btn btn-ghost" type="button" id="updateIdle" ${disabled}>Update when idle</button>
        <button class="btn btn-primary" type="button" id="updateNow" ${disabled}>Update now</button>
      </div>
      <p class="update-status" id="updateModalStatus" hidden></p>
    </div>
  `;
  bindDialogDismiss(dlg);
  $("#updateCancel")?.addEventListener("click", () => dlg.close());
  $("#updateNow")?.addEventListener("click", () => void applyFromModal("now"));
  $("#updateIdle")?.addEventListener("click", () => void applyFromModal("idle"));
  dlg.showModal();
}

async function applyFromModal(mode: "now" | "idle"): Promise<void> {
  const nowBtn = $("#updateNow") as HTMLButtonElement | null;
  const idleBtn = $("#updateIdle") as HTMLButtonElement | null;
  if (nowBtn) nowBtn.disabled = true;
  if (idleBtn) idleBtn.disabled = true;

  if (mode === "idle") {
    setModalStatus("Queued. Mission Control will install and restart when the system is idle.");
  } else {
    setModalStatus("Stopping active work and installing...");
  }

  try {
    // Capture the prior outcome before the updater spawns. If the new server is
    // already up by the watcher's first probe, that fresh outcome must read as
    // "new", not as the baseline (which would reproduce the original timeout).
    const baselineAt = mode === "now" ? (await probeVersionStatus())?.lastUpdate?.at ?? null : null;
    const res = await api<{ applying?: boolean; queued?: boolean }>("/api/update/apply", {
      method: "POST",
      body: JSON.stringify({ mode })
    });
    if (mode === "idle" && res?.queued) {
      const dlg = updateDialog();
      if (dlg) dlg.close();
      return;
    }
    if (mode === "now" && res?.applying) {
      setModalStatus("Installing the update and restarting Mission Control...");
      void awaitServerRestart(
        {
          probe: () => probeVersionStatus(() => setModalStatus(
            "If Mission Control doesn’t reopen, sign in from Applications or use the startup link in Terminal."
          )),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          now: () => Date.now(),
          reload: () => window.location.reload(),
          onTimeout: () =>
            setModalStatus("Restart timed out. Open Mission Control from Applications or use the startup link in Terminal, then refresh this tab.")
        },
        baselineAt
      );
    }
  } catch (error) {
    setModalStatus(`Failed: ${(error as Error).message}`);
    if (nowBtn) nowBtn.disabled = false;
    if (idleBtn) idleBtn.disabled = false;
  }
}

/** Resolve the version status when the server answers, null on any network failure. */
async function probeVersionStatus(onLoginRequired?: () => void): Promise<VersionStatus | null> {
  try {
    return await api<VersionStatus>("/api/version");
  } catch (error) {
    if (error instanceof DashboardLoginRequired) onLoginRequired?.();
    return null;
  }
}

/** Injectable dependencies so the restart watcher is testable without a browser. */
export interface RestartWatcherDeps {
  /** Resolve the version status when the server answers, null on any network failure. */
  probe: () => Promise<VersionStatus | null>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  reload: () => void;
  /** Called when no restart is observed before the deadline. */
  onTimeout: () => void;
}

const RESTART_INTERVAL_MS = 1500;
// Exceeds the detached updater's 5-min `npm install` cap plus boot, so a slow
// install still recovers instead of falling back to the manual-refresh message.
const RESTART_TIMEOUT_MS = 6 * 60 * 1000;

/**
 * After "Update now" returns `applying: true`, watch for the update to complete
 * and reload the page so the freshly installed client bundle is loaded.
 *
 * `baselineAt` is the `lastUpdate.at` captured BEFORE the apply request spawned
 * the updater. The detached updater writes a fresh `lastUpdate` outcome to disk
 * *before* it relaunches the server, so the moment the new server answers
 * `/api/version` it reports an outcome whose `at` differs from the baseline.
 * Detecting that fresh outcome reloads correctly even when the restart falls
 * entirely between two probes (which an outage-based check would miss) and even
 * when the new server is already up by the first watch probe (which would
 * otherwise mistake the fresh outcome for the baseline). Any fresh outcome
 * counts as completion, success or failure: a failed update reloads so polling
 * can toast the error instead of sitting on "Restarting..." until the deadline.
 * Falls back to `onTimeout` when no fresh outcome appears in time, so the UI
 * never sits on a promise it cannot fulfill.
 */
export async function awaitServerRestart(
  deps: RestartWatcherDeps,
  baselineAt: string | null,
  intervalMs = RESTART_INTERVAL_MS,
  timeoutMs = RESTART_TIMEOUT_MS
): Promise<void> {
  const deadline = deps.now() + timeoutMs;
  while (deps.now() < deadline) {
    await deps.sleep(intervalMs);
    const outcome = (await deps.probe())?.lastUpdate;
    if (outcome && outcome.at !== baselineAt) {
      deps.reload();
      return;
    }
  }
  deps.onTimeout();
}

function toastOutcome(outcome: UpdateOutcome): void {
  if (outcome.result === "ok") {
    toast(outcome.to ? `Mission Control updated to ${outcome.to}.` : "Mission Control updated.", {
      tone: "success"
    });
  } else {
    toast(outcome.message ?? "Mission Control update failed.", { tone: "error", persistent: true });
  }
}

function rememberVersionStatus(next: VersionStatus): void {
  if (status?.fetchedAt && (!next.fetchedAt || status.fetchedAt > next.fetchedAt)) return;
  const previous = updatePillModel(status);
  status = next;
  if (next.lastUpdate && !toastedAt.has(next.lastUpdate.at)) {
    toastedAt.add(next.lastUpdate.at);
    toastOutcome(next.lastUpdate);
  }
  if (previous.visible !== next.behind || (next.behind && previous.latest !== next.latest)) {
    renderUpdatePill();
  }
}

export async function checkForUpdates(): Promise<VersionStatus> {
  const next = await api<VersionStatus>("/api/version/check", { method: "POST" });
  if (!next) throw new Error("The server returned no version status.");
  rememberVersionStatus(next);
  return next;
}

async function pollVersionStatus(): Promise<void> {
  try {
    const next = await api<VersionStatus>("/api/version");
    if (next) rememberVersionStatus(next);
  } catch {
    // Network or server hiccup: keep the last known status and try again later.
  }
}

export function startVersionPolling(): void {
  if (pollTimer !== null) return;
  void pollVersionStatus();
  pollTimer = window.setInterval(() => {
    void pollVersionStatus();
  }, POLL_MS);
}
