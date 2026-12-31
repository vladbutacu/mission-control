import type { UpdateAttempt } from "../../../scripts/update-record.mjs";
import { copyUpdateDiagnostics, updateProgress } from "./update-progress.js";
import { api } from "@ui/data/api.js";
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
  attempt?: UpdateAttempt | null;
  recoveryDiagnostic?: "retired_cleanup_failed" | "switch_pending" | null;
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

const listeners = new Set<(value: VersionStatus) => void>();
let progressTimer: number | null = null;
let requestSequence = 0;
let acceptedSequence = 0;

export function subscribeUpdateStatus(listener: (value: VersionStatus) => void): () => void {
  listeners.add(listener);
  if (progressTimer === null) {
    progressTimer = window.setInterval(() => {
      if (status?.attempt?.result === null) void refreshUpdateStatus();
    }, 2000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && progressTimer !== null) {
      window.clearInterval(progressTimer);
      progressTimer = null;
    }
  };
}

export async function refreshUpdateStatus(signal?: AbortSignal): Promise<VersionStatus | null> {
  const sequence = ++requestSequence;
  try {
    const next = await api<VersionStatus>("/api/version", signal ? { signal } : {});
    if (next && !signal?.aborted && sequence >= acceptedSequence) {
      acceptVersionStatus(next, sequence);
    }
    return next;
  } catch {
    return null;
  }
}

function setModalStatus(message: string): void {
  const el = $("#updateModalStatus");
  if (!el) return;
  el.hidden = false;
  el.textContent = message;
}

function offerTarget(value: VersionStatus): string {
  return value.attempt?.result === null ? value.attempt.to : value.latest ?? value.attempt?.to ?? "latest";
}

function renderModalProgress(value: VersionStatus, root = ""): void {
  const target = $("#updateTarget");
  const previousSuccess = value.attempt?.result === "ok" && value.behind;
  const attempt = previousSuccess ? null : value.attempt;
  if (target) target.textContent = offerTarget(value);
  const region = $("#updateProgress");
  const copy = $("[data-update-copy]") as HTMLButtonElement | null;
  if (!region) return;
  const progress = attempt ? updateProgress(attempt, Date.now(), root) : null;
  const title = $("#updateTitle");
  if (title) title.textContent = progress?.failed ? "Update failed" : progress?.active
    ? "Updating Mission Control" : attempt?.result === "ok" ? "Update completed" : "Update Mission Control";
  const hint = $("#updateHint");
  if (hint) hint.hidden = !!progress;
  region.hidden = !progress;
  const lines = progress ? [progress.label, progress.timing,
    ...(progress.failed && progress.log ? [`Log: ${progress.log}`] : [])] : [];
  while (region.children.length > lines.length) region.lastElementChild?.remove();
  lines.forEach((text, index) => {
    const line = region.children[index] ?? region.appendChild(document.createElement(index === 0 ? "strong" : "p"));
    if (line.textContent !== text) line.textContent = text;
  });
  if (copy) {
    copy.hidden = !progress;
    if (copy.parentElement) copy.parentElement.hidden = !progress;
    copy.onclick = () => {
      if (!progress) return;
      void copyUpdateDiagnostics(progress.details)
        .then(() => setModalStatus("Diagnostics copied."))
        .catch(() => setModalStatus(`Copy these diagnostics manually. ${progress.details}`));
    };
  }
  const busy = progress?.active;
  const now = $("#updateNow") as HTMLButtonElement | null;
  const idle = $("#updateIdle") as HTMLButtonElement | null;
  if (now) {
    now.disabled = !value.canSelfUpdate || !!busy || !value.behind || attempt?.diagnostic === "cleanup_failed";
    now.dataset["target"] = value.latest ?? "";
    now.textContent = progress?.failed && value.latest !== attempt?.to
      ? `Update to ${value.latest}` : progress?.failed ? "Retry update" : "Update now";
  }
  if (idle) {
    idle.disabled = now?.disabled ?? true;
    idle.textContent = progress?.failed && value.latest !== attempt?.to
      ? `Update to ${value.latest} when idle` : "Update when idle";
  }
}

export function openUpdateModal(s: VersionStatus, root = ""): void {
  const dlg = updateDialog();
  if (!dlg) return;
  const from = escapeHtml(s.installed ?? "current");
  const to = escapeHtml(offerTarget(s));
  dlg.innerHTML = `
    <div class="update-panel">
      <h2 id="updateTitle" class="update-title">Update Mission Control</h2>
      <p class="update-message">Version <strong>${from}</strong> &rarr; <strong id="updateTarget">${to}</strong>.</p>
      <p id="updateHint" class="update-hint">The current app stays available while the update is prepared.</p>
      <div id="updateProgress" class="update-hint" role="status" hidden></div>
      <div hidden><button class="btn btn-ghost" type="button" data-update-copy>Copy diagnostics</button></div>
      <div class="update-actions">
        <button class="btn btn-ghost" type="button" id="updateCancel">Close</button>
        <button class="btn btn-ghost" type="button" id="updateIdle">Update when idle</button>
        <button class="btn btn-primary" type="button" id="updateNow">Update now</button>
      </div>
      <p class="update-status" id="updateModalStatus" role="status" hidden></p>
    </div>
  `;
  dlg.setAttribute("aria-labelledby", "updateTitle");
  bindDialogDismiss(dlg);
  renderModalProgress(s, root);
  $("#updateCancel")?.addEventListener("click", () => dlg.close());
  $("#updateNow")?.addEventListener("click", () => void applyFromModal("now"));
  $("#updateIdle")?.addEventListener("click", () => void applyFromModal("idle"));
  const unsubscribe = subscribeUpdateStatus((value) => renderModalProgress(value, root));
  dlg.addEventListener("close", unsubscribe, { once: true });
  dlg.showModal();
}

async function applyFromModal(mode: "now" | "idle"): Promise<void> {
  const nowBtn = $("#updateNow") as HTMLButtonElement | null;
  const idleBtn = $("#updateIdle") as HTMLButtonElement | null;
  if (nowBtn) nowBtn.disabled = true;
  if (idleBtn) idleBtn.disabled = true;
  setModalStatus("Requesting update…");
  try {
    const res = await api<{ attempt?: UpdateAttempt; capability?: string }>("/api/update/apply", {
      method: "POST", body: JSON.stringify({ mode, target: nowBtn?.dataset["target"], route: location.pathname + location.hash })
    });
    if (!res?.attempt) throw new Error("The server did not return an update attempt.");
    if (mode === "now" && res.capability) {
      sessionStorage.setItem("mc-update-handoff", JSON.stringify({ id: res.attempt.id, capability: res.capability }));
    }
    acceptedSequence = ++requestSequence;
    rememberVersionStatus({ ...(status ?? {
      installed: res.attempt.from, latest: res.attempt.to, behind: true, canSelfUpdate: true,
      fetchedAt: null, lastUpdate: null
    }), attempt: res.attempt });
    const message = $("#updateModalStatus");
    if (message) message.hidden = true;
    void refreshUpdateStatus();
  } catch (error) {
    setModalStatus((error as Error).message);
    if (nowBtn) nowBtn.disabled = false;
    if (idleBtn) idleBtn.disabled = false;
    void refreshUpdateStatus();
  }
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

function acceptVersionStatus(next: VersionStatus, sequence: number): void {
  if (sequence < acceptedSequence) return;
  acceptedSequence = sequence;
  rememberVersionStatus(next);
}

function handoffUpdate(attempt: UpdateAttempt | null | undefined): void {
  if (!attempt) return;
  const stored = sessionStorage.getItem("mc-update-handoff");
  if (!stored) return;
  try {
    const { id, capability } = JSON.parse(stored) as { id: string; capability: string };
    if (id !== attempt.id) return;
    if (attempt.stage === "handoff" && Number.isInteger(attempt.handoffPort) &&
        attempt.handoffPort! > 0 && attempt.handoffPort! <= 65535 && /^[\w-]{43}$/.test(capability)) {
      sessionStorage.removeItem("mc-update-handoff");
      location.replace("http://127.0.0.1:" + attempt.handoffPort + "/#" + capability);
    } else if (attempt.result !== null) sessionStorage.removeItem("mc-update-handoff");
  } catch { sessionStorage.removeItem("mc-update-handoff"); }
}

function rememberVersionStatus(next: VersionStatus): void {
  if (status?.fetchedAt && next.fetchedAt && status.fetchedAt > next.fetchedAt) return;
  const previous = updatePillModel(status);
  status = next;
  handoffUpdate(next.attempt);
  for (const listener of listeners) listener(next);
  if (next.lastUpdate && !toastedAt.has(next.lastUpdate.at)) {
    toastedAt.add(next.lastUpdate.at);
    toastOutcome(next.lastUpdate);
  }
  if (previous.visible !== next.behind || (next.behind && previous.latest !== next.latest)) {
    renderUpdatePill();
  }
}

export async function checkForUpdates(): Promise<VersionStatus> {
  const sequence = ++requestSequence;
  const next = await api<VersionStatus>("/api/version/check", { method: "POST" });
  if (!next) throw new Error("The server returned no version status.");
  acceptVersionStatus(next, sequence);
  return status ?? next;
}

export function startVersionPolling(): void {
  if (pollTimer !== null) return;
  void refreshUpdateStatus();
  pollTimer = window.setInterval(() => {
    void refreshUpdateStatus();
  }, POLL_MS);
  subscribeUpdateStatus(() => {});
}
