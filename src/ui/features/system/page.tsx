import { ui } from "@ui/app/state.js";
import { AutonomyPanel } from "@ui/features/autonomy/page.js";
import { RuntimeAssetsPanel } from "./runtime-assets.js";
import { RunGroupList } from "@ui/features/runs/page.js";
import { isMaintenanceRun } from "@ui/features/runs/groups.js";
import { BackupSchedulePanel } from "./backup-schedule.js";
import { OperationalHistory } from "./operational-history.js";

export function MaintenancePanel() {
  const runs = (ui.data?.runs ?? []).filter(isMaintenanceRun);
  const runLabel = runs.length === 1 ? "run" : "runs";

  return (
    <>
      <AutonomyPanel scope={{ kind: "harness" }} />
      <BackupSchedulePanel />
      <RuntimeAssetsPanel />
      <OperationalHistory />
      <section class="project-panel">
        <div class="project-section-head">
          <div>
            <h2>Maintenance runs</h2>
            <span class="muted">
              {runs.length} {runLabel} from background jobs.
            </span>
          </div>
        </div>
        {runs.length === 0 ? (
          <div class="empty-state">No maintenance runs yet.</div>
        ) : (
          <RunGroupList runs={runs} />
        )}
      </section>
    </>
  );
}
