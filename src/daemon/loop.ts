import { fullWake } from "../autonomy/power.ts";
import { pickDueAutomaticJob, runAutonomyJob } from "../autonomy/jobs.ts";
import { reconcileStuckPushedTasks } from "../core/bootstrap/reconciliation.ts";
import { recoverStoppedStructuredAttempts } from "../core/bootstrap/steering-recovery.ts";
import { reconcileStaleQualityGates } from "../core/projects/quality-gate-generation.ts";
import { processAllApprovedTasks } from "./processor.ts";
import { pickDueProjectJob, runProjectJob } from "../core/projects/scoped-autonomy.ts";
import { refreshForgeReviews } from "../core/tasks/forge-review.ts";
import { withStateWriteLease } from "../core/backup/archive.ts";
import { startBackupScheduler } from "../core/backup/schedule.ts";

export interface DaemonHandle {
  /** Stop the loop. Idempotent. Resolves once the in-flight tick completes. */
  stop(): Promise<void>;
}

export interface DaemonOptions {
  root: string;
  intervalMs?: number;
  autonomy?: boolean;
  /**
   * Optional logger. Default: console.log. Set to () => {} to silence the loop
   * (useful when the server already logs lifecycle events).
   */
  log?: (message: string) => void;
  /** Surface unexpected errors. Default: console.error. */
  onError?: (error: unknown) => void;
}

/**
 * Start a non-blocking task + autonomy loop for the given harness root.
 * Returns a handle that stops the loop and waits for the in-flight tick to
 * settle so Ctrl+C never tears the daemon mid-tick.
 */
export function startDaemonLoop(options: DaemonOptions): DaemonHandle {
  const interval = options.intervalMs ?? 5_000;
  const log = options.log ?? ((message: string) => console.log(message));
  const onError = options.onError ?? ((err: unknown) => console.error(err));

  let stopped = false;
  let inflightTick: Promise<void> | undefined;
  const backupScheduler = startBackupScheduler(options.root, { onError });

  async function tickReconciliation(): Promise<void> {
    if (stopped) return;
    try {
      await recoverStoppedStructuredAttempts(options.root);
      const result = await reconcileStuckPushedTasks(options.root);
      if (result.reconciled > 0) {
        log(`daemon: reconciled ${result.reconciled} stuck pushed task(s)`);
      }
    } catch (error) {
      onError(error);
    }
  }

  async function tickQualityGateRecovery(): Promise<void> {
    if (stopped) return;
    try {
      const recovered = await reconcileStaleQualityGates(options.root);
      if (recovered > 0) {
        log(`daemon: re-kicked ${recovered} stale quality-gate generation(s)`);
      }
    } catch (error) {
      onError(error);
    }
  }

  async function tickTasks(): Promise<void> {
    if (stopped) return;
    try {
      const forge = await refreshForgeReviews(options.root);
      if (forge.ready || forge.changesRequested || forge.staleOrUnverified || forge.failed) {
        log(`daemon: forge review refresh -> ${forge.ready} ready, ${forge.changesRequested} changes requested, ${forge.staleOrUnverified} stale or unverified, ${forge.failed} failed`);
      }
      if (stopped) return;
      const launched = await processAllApprovedTasks(options.root);
      for (const result of launched) {
        log(`daemon: ran turn -> run ${result.runId} (${result.execution})`);
      }
    } catch (error) {
      onError(error);
    }
  }

  async function tickAutonomy(): Promise<void> {
    if (stopped) return;
    if (options.autonomy === false) return;
    try {
      // Daemon-maintenance jobs (cross-cutting infra) run first.
      const harnessJob = await pickDueAutomaticJob(options.root);
      if (harnessJob?.nextRunAt) {
        const result = await runAutonomyJob(options.root, harnessJob.id, { scheduledAt: harnessJob.nextRunAt });
        log(`daemon: maintenance ${harnessJob.id} -> ${result.status} (${result.summary})`);
        return;
      }
      // Then per-project scoped jobs.
      const projectJob = await pickDueProjectJob(options.root);
      if (projectJob) {
        const result = await runProjectJob(options.root, projectJob.projectId, projectJob.jobName, {
          scheduledAt: projectJob.scheduledAt
        });
        log(`daemon: project:${projectJob.projectId}:${projectJob.jobName} -> ${result.status} (${result.summary})`);
        return;
      }
    } catch (error) {
      onError(error);
    }
  }

  function tick(): void {
    if (stopped || inflightTick) return;
    inflightTick = withStateWriteLease(options.root, "daemon tick", async () => {
      if (!await fullWake() || stopped) return;
      await tickReconciliation();
      await tickQualityGateRecovery();
      await tickTasks();
      await tickAutonomy();
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes("backup or restore is in progress")) return;
      // Stages report failures through onError. A failing error handler must not stop future ticks.
      onError(error);
    }).finally(() => { inflightTick = undefined; });
  }

  // Fire once immediately so a freshly started server doesn't wait `interval`
  // ms before processing approved tasks. Don't await — the server boot must
  // not block on this.
  tick();
  const handle = setInterval(tick, interval);
  // Don't keep the event loop alive purely for the loop. We always have the
  // http server keeping it alive when this is in-process; for the standalone
  // daemon, SIGINT clears the interval.
  if (typeof handle === "object" && "unref" in (handle as object)) {
    (handle as { unref?: () => void }).unref?.();
  }

  return {
    async stop() {
      stopped = true;
      clearInterval(handle);
      await backupScheduler.stop();
      await inflightTick;
    }
  };
}
