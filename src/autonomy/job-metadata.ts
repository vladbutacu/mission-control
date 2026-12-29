import { readJsonFile, updateJsonFile } from "../core/infra/fs.ts";
import { autonomyRunsPath, type AutonomyJob, type AutonomyRunResult } from "./job-types.ts";
import { nextRunFor, now } from "./job-schedule.ts";

type Reconcile = (stored: AutonomyJob[]) => { jobs: AutonomyJob[]; changed: boolean };

export async function listJobs(root: string, file: string, reconcile: Reconcile): Promise<AutonomyJob[]> {
  const snapshot = reconcile(await readJsonFile<AutonomyJob[]>(root, file, []));
  if (!snapshot.changed) return snapshot.jobs;
  return updateJsonFile<AutonomyJob[]>(root, file, [], (current) => reconcile(current).jobs);
}

export async function updateJob(
  root: string,
  file: string,
  reconcile: Reconcile,
  id: string,
  change: (job: AutonomyJob) => AutonomyJob,
  missing: string
): Promise<AutonomyJob> {
  const updated = await updateJsonFile<AutonomyJob[]>(root, file, [], (current) => {
    const { jobs } = reconcile(current);
    const index = jobs.findIndex((job) => job.id === id);
    if (index < 0) throw new Error(missing);
    jobs[index] = change(jobs[index]!);
    return jobs;
  });
  return updated.find((job) => job.id === id)!;
}

export function recordRun(job: AutonomyJob, result: AutonomyRunResult): AutonomyJob {
  const lastRunAt = now();
  const next = { ...job, lastRunAt, lastStatus: result.status, lastSummary: result.summary };
  const due = nextRunFor(job.schedule, lastRunAt);
  if (due) next.nextRunAt = due;
  else delete next.nextRunAt;
  return next;
}

export type RecordedAutonomyRun = AutonomyRunResult & { attemptId?: string };

export async function appendRun(root: string, jobId: string, result: AutonomyRunResult, attemptId?: string): Promise<void> {
  await updateJsonFile<RecordedAutonomyRun[]>(root, autonomyRunsPath(root), [], (history) =>
    [{ ...result, jobId, ...(attemptId ? { attemptId } : {}) }, ...history.slice(0, 199)]
  );
}
