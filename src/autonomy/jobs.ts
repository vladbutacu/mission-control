import { ensureRepositoryReady } from "../core/bootstrap/repository.ts";
import { availableJob, runClaimedJob, type JobInvocation } from "./job-claims.ts";
import { listJobs, recordRun, updateJob } from "./job-metadata.ts";
import {
  DEFAULT_JOBS,
  jobsPath,
  type AutonomyJob,
  type AutonomyJobStatus,
  type AutonomyRunMode,
  type AutonomyRunResult
} from "./job-types.ts";
import { parseSchedule, withDefaults } from "./job-schedule.ts";
import { AUTONOMY_JOB_HANDLERS, registeredJobHandler } from "./registry.ts";

export type { AutonomyJob, AutonomyJobStatus, AutonomyRunMode, AutonomyRunResult } from "./job-types.ts";

export async function listAutonomyJobs(root: string): Promise<AutonomyJob[]> {
  await ensureRepositoryReady(root);
  return listJobs(root, jobsPath(root), reconcileGlobalJobs);
}

function reconcileGlobalJobs(stored: AutonomyJob[]) {
  const byId = new Map(stored.map((job) => [job.id, withDefaults(job)] as const));
  const defaultIds = new Set(DEFAULT_JOBS.map((def) => def.id));
  let changed = stored.length !== DEFAULT_JOBS.length ||
    stored.some(job => !job.nextRunAt && parseSchedule(job.schedule) !== null);
  // Prune stored globals that are no longer maintenance defaults (e.g. jobs
  // reclassified to per-project scope). Without this they linger in the
  // Maintenance view with no handler.
  for (const id of [...byId.keys()]) {
    if (!defaultIds.has(id)) {
      byId.delete(id);
      changed = true;
    }
  }
  for (const def of DEFAULT_JOBS) {
    const existing = byId.get(def.id);
    if (!existing) {
      byId.set(def.id, withDefaults(def));
      changed = true;
      continue;
    }
    let next = existing;
    if (existing.title !== def.title || existing.description !== def.description) {
      next = { ...next, title: def.title, description: def.description };
    }
    if (def.id === "clickup-ticket-sync") {
      if (existing.schedule !== def.schedule) {
        next = { ...next, schedule: def.schedule, runMode: def.runMode };
        delete next.nextRunAt;
      }
      if (existing.approvalPolicy !== def.approvalPolicy) {
        next = { ...next, approvalPolicy: def.approvalPolicy };
      }
    }
    if (next !== existing) {
      changed = true;
      byId.set(def.id, withDefaults(next));
    }
  }
  return { jobs: [...byId.values()], changed };
}

async function changeGlobalJob(root: string, id: string, change: (job: AutonomyJob) => AutonomyJob) {
  await ensureRepositoryReady(root);
  return updateJob(root, jobsPath(root), reconcileGlobalJobs, id, change, `Autonomy job not found: ${id}`);
}

export async function setAutonomyJobRunMode(
  root: string,
  jobId: string,
  runMode: AutonomyRunMode
): Promise<AutonomyJob> {
  if (runMode !== "manual" && runMode !== "automatic") {
    throw new Error("Autonomy job runMode must be manual or automatic.");
  }
  return changeGlobalJob(root, jobId, (job) => ({ ...job, runMode }));
}

export async function setAutonomyJobStatus(
  root: string,
  jobId: string,
  status: AutonomyJobStatus
): Promise<AutonomyJob> {
  if (status !== "active" && status !== "paused") {
    throw new Error("Autonomy job status must be active or paused.");
  }
  return changeGlobalJob(root, jobId, (job) => ({ ...job, status }));
}

export async function runAutonomyJob(
  root: string, jobId: string, invocation: JobInvocation = {}, expectedFailureAt?: string
): Promise<AutonomyRunResult> {
  return runClaimedJob({
    root, file: jobsPath(root), lineage: jobId, invocation,
    ...(expectedFailureAt !== undefined ? { expectedFailureAt } : {}),
    async current() {
      const job = (await listAutonomyJobs(root)).find(candidate => candidate.id === jobId);
      if (!job) throw new Error(`Autonomy job not found: ${jobId}`);
      if (job.status !== "active") throw new Error(`Autonomy job is not active: ${jobId}`);
      return job;
    },
    async execute() {
      const handler = registeredJobHandler(AUTONOMY_JOB_HANDLERS, jobId);
      return handler ? handler(root) :
        { jobId, status: "blocked", summary: "Unknown autonomy job", proposalsCreated: 0 };
    },
    async record(result) {
      await changeGlobalJob(root, jobId, current => recordRun(current, result));
    }
  });
}

export async function pickDueAutomaticJob(root: string): Promise<AutonomyJob | null> {
  for (const job of await listAutonomyJobs(root)) {
    if (job.status !== "active" || job.runMode !== "automatic") continue;
    if (job.nextRunAt && Date.parse(job.nextRunAt) <= Date.now() &&
        await availableJob(root, job.id, job.nextRunAt)) return job;
  }
  return null;
}
