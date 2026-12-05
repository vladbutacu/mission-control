import { ui } from "@ui/app/state.js";
import { AutonomyPanel } from "@ui/features/autonomy/page.js";
import { RunGroupList } from "@ui/features/runs/page.js";
import { isMaintenanceRun } from "@ui/features/runs/groups.js";
import { BackupSchedulePanel } from "./backup-schedule.js";
import { OperationalHistory } from "./operational-history.js";

export function MaintenancePanel() {
  const runs = (ui.data?.runs ?? []).filter(isMaintenanceRun);
  const runLabel = runs.length === 1 ? "run" : "runs";

  return (
    <div class="system-maintenance">
      <AutonomyPanel scope={{ kind: "harness" }}>
        <details class="system-disclosure">
          <summary>Job run history <span class="muted">· {runs.length} {runLabel}</span></summary>
          {runs.length ? <RunGroupList runs={runs} /> : <p class="muted">No job runs yet.</p>}
        </details>
      </AutonomyPanel>
      <BackupSchedulePanel />
      <OperationalHistory />
    </div>
  );
}
