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
        <div>
          <h2 id="backupScheduleHeading">Scheduled backups</h2>
          <span class="muted">Keep verified recovery copies outside the harness data folder.</span>
        </div>
      </div>
      <form class="backup-schedule-form" onSubmit={(event) => void save(event)}>
        {saved?.restorePaused ? (
          <p class="muted" role="status">This schedule was paused during restore. Review its destination before enabling it.</p>
        ) : null}
        <label class="backup-schedule-toggle">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled((event.currentTarget as HTMLInputElement).checked)}
          />
          <span>Enable scheduled backups</span>
        </label>
        <div class="form-grid">
          <label class="field wide">
            <span class="field-label">Destination folder</span>
            <input
              class="input"
              type="text"
              value={destination}
              placeholder="/path/to/recovery-copies"
              onInput={(event) => setDestination((event.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <label class="field">
            <span class="field-label">Backup every (hours)</span>
            <input
              class="input"
              type="number"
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
              min={1}
              max={30}
              step={1}
              value={retentionCount}
              onInput={(event) => setRetentionCount(Number((event.currentTarget as HTMLInputElement).value))}
            />
          </label>
        </div>
        <div class="backup-schedule-status">
          <span>Last successful backup: {displayDate(saved?.lastSuccessfulBackup?.completedAt)}</span>
          {saved?.lastSuccessfulBackup ? <code>{saved.lastSuccessfulBackup.archivePath}</code> : null}
          <span>Latest attempt: {displayDate(saved?.lastAttemptAt)}</span>
          {saved?.latestFailure ? <p class="backup-schedule-error" role="alert">{saved.latestFailure.message}</p> : null}
          {saved?.latestRotationFailure ? (
            <p class="backup-schedule-error" role="alert">
              The backup succeeded, but older copies could not be rotated: {saved.latestRotationFailure.message}
            </p>
          ) : null}
        </div>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary" disabled={busy}>
            {busy ? "Saving…" : "Save schedule"}
          </button>
        </div>
      </form>
    </section>
  );
}
