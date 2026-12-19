import { useEffect, useState } from "preact/hooks";

import type { BackupScheduleState } from "@ui/app/types.js";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { errorToast, toast } from "@ui/overlays/toast.js";

function displayDate(value: string | null | undefined): string {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function BackupSchedulePanel() {
  const saved = ui.data?.backupSchedule;
  const [enabled, setEnabled] = useState(saved?.enabled ?? false);
  const [destination, setDestination] = useState(saved?.destination ?? "");
  const [intervalHours, setIntervalHours] = useState(saved?.intervalHours ?? 24);
  const [retentionCount, setRetentionCount] = useState(saved?.retentionCount ?? 7);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!saved) return;
    setEnabled(saved.enabled);
    setDestination(saved.destination);
    setIntervalHours(saved.intervalHours);
    setRetentionCount(saved.retentionCount);
  }, [saved?.enabled, saved?.destination, saved?.intervalHours, saved?.retentionCount]);

  async function save(event: Event): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const updated = await api<BackupScheduleState>("/api/backups/schedule", {
        method: "PUT",
        body: JSON.stringify({ enabled, destination, intervalHours, retentionCount })
      });
      if (!updated) throw new Error("The server did not return the saved backup schedule.");
      ui.data = { ...ui.data!, backupSchedule: updated };
      toast("Backup schedule saved.", { tone: "success" });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
    } catch (error) {
      errorToast(error instanceof Error ? error.message : "Could not save the backup schedule.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="project-panel backup-schedule-panel" aria-labelledby="backupScheduleHeading">
      <div class="project-section-head">
        <h2 id="backupScheduleHeading">Scheduled backups</h2>
        <span class="backup-schedule-state">{saved?.restorePaused ? "Paused after restore" : saved?.enabled ? "On" : "Off"}</span>
      </div>
      <div class="backup-schedule-status">
        {saved?.lastSuccessfulBackup ? (
          <span>Last successful backup <time dateTime={saved.lastSuccessfulBackup.completedAt}>{displayDate(saved.lastSuccessfulBackup.completedAt)}</time></span>
        ) : <span>No completed backup yet.</span>}
        {saved?.lastAttemptAt && saved.lastAttemptAt !== saved.lastSuccessfulBackup?.completedAt && saved.latestFailure ? (
          <span>Last attempt <time dateTime={saved.lastAttemptAt}>{displayDate(saved.lastAttemptAt)}</time></span>
        ) : null}
        {saved?.latestFailure ? <p class="backup-schedule-error" role="alert">{saved.latestFailure.message}</p> : null}
        {saved?.latestRotationFailure ? (
          <p class="backup-schedule-error" role="alert">
            The backup succeeded. Older copies could not be removed. {saved.latestRotationFailure.message}
          </p>
        ) : null}
      </div>
      <details class="system-disclosure">
        <summary>Backup settings</summary>
        <form class="backup-schedule-form" onSubmit={(event) => void save(event)}>
          {saved?.restorePaused ? (
            <p class="muted" role="status">Check the destination before turning backups back on.</p>
          ) : null}
          {saved?.lastSuccessfulBackup ? <code class="muted">{saved.lastSuccessfulBackup.archivePath}</code> : null}
          <label class="backup-schedule-toggle">
            <input
              type="checkbox"
              disabled={busy}
              checked={enabled}
              onChange={(event) => setEnabled((event.currentTarget as HTMLInputElement).checked)}
            />
            <span>Enable scheduled backups</span>
          </label>
          <div class="form-grid">
            <label class="field wide">
              <span id="backup-destination-label" class="field-label">Destination folder</span>
              <input
                class="input"
                type="text"
                disabled={busy}
                value={destination}
                placeholder="/path/to/backups"
                aria-labelledby="backup-destination-label"
                aria-describedby="backup-destination-help"
                onInput={(event) => setDestination((event.currentTarget as HTMLInputElement).value)}
              />
              <span id="backup-destination-help" class="muted">Choose a folder outside the Mission Control data folder.</span>
            </label>
            <label class="field">
              <span class="field-label">Backup interval (hours)</span>
              <input
                class="input"
                type="number"
                disabled={busy}
                min={1}
                max={8760}
                step={1}
                value={intervalHours}
                onInput={(event) => setIntervalHours(Number((event.currentTarget as HTMLInputElement).value))}
              />
            </label>
            <label class="field">
              <span class="field-label">Keep verified copies</span>
              <input
                class="input"
                type="number"
                disabled={busy}
                min={1}
                max={30}
                step={1}
                value={retentionCount}
                onInput={(event) => setRetentionCount(Number((event.currentTarget as HTMLInputElement).value))}
              />
            </label>
          </div>
          <p class="muted">Restoring notes requires the original project enrollment and unchanged notes. Use <code>--without-project-notes</code> to recover other data.</p>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary" disabled={busy}>
              {busy ? "Saving…" : "Save schedule"}
            </button>
          </div>
        </form>
      </details>
    </section>
  );
}
