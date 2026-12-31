import { join } from "node:path";
import { pathExists } from "../core/infra/fs.ts";
import { readStoredProjects } from "../core/projects/registry.ts";
import { engineeringReviews, interruptEngineeringDispatches } from "../core/storage/claims.ts";
import type { Transaction } from "../core/storage/transactions.ts";
import type { JobReview } from "../shared/job-review.ts";
import { readJobClaims, withJobClaims } from "./claim-store.ts";
import { attemptLineage, jobClaimKey, jobReviewId } from "./job-identity.ts";
import type { HarnessRun } from "../core/types.ts";
import { listAllRuns } from "../core/tasks/runs.ts";
import type { AutonomyJob } from "./job-types.ts";

const inflightJobIds = new Set<string>();

export function markAutonomyJobRunning(jobId: string): void {
  inflightJobIds.add(jobId);
}

export function clearAutonomyJobRunning(jobId: string): void {
  inflightJobIds.delete(jobId);
}

// The server checks for a running instance before recovery and starts the scheduler afterwards.
export async function interruptPreviousJobs(root: string) {
  if (!await pathExists(root, join(root, "data/autonomy-claims"))) return;
  const { owner, effect } = jobClaimKey("*", "*");
  await withJobClaims(root, tx => interruptEngineeringDispatches(tx, owner, effect));
}

export async function listJobReviews(root: string): Promise<JobReview[]> {
  if (!await pathExists(root, join(root, "data/autonomy-claims"))) return [];
  return jobReviews(root, false);
}

export async function listJobReviewsReadOnly(root: string): Promise<JobReview[]> {
  return jobReviews(root, true);
}

async function jobReviews(root: string, readOnly: boolean): Promise<JobReview[]> {
  const { owner, effect } = jobClaimKey("*", "*");
  const query = (tx: Transaction) => engineeringReviews(tx, owner, effect, Date.now());
  const pending = (readOnly ? await readJobClaims(root, query) : await withJobClaims(root, query)) ?? [];
  if (!pending.length) return [];
  const projects = await readStoredProjects(root);
  return pending.filter(attempt => !inflightJobIds.has(attempt.lineage)).map(attempt => {
    const [, projectId, name] = /^project:([^:]+):(.+)$/.exec(attempt.lineage) ?? [];
    const jobId = name ?? attempt.lineage;
    const project = projects.find(item => item.id === projectId);
    const title = jobId.replace(/-/g, " ");
    return {
      id: jobReviewId(attempt),
      jobId, ...(projectId ? { projectId } : {}),
      label: projectId ? `${project?.name ?? projectId} · ${title}` : title
    };
  });
}

function runLineage(run: HarnessRun): string {
  return attemptLineage(run.autonomyAttempt?.id) ?? run.taskId.slice("autonomy:".length);
}

export type AutonomyJobWithRuntime = AutonomyJob & {
  isRunning: boolean;
  activeRunId?: string;
  needsReview: boolean;
  reviewId?: string;
};

export async function attachAutonomyJobRuntime(
  root: string,
  jobs: (AutonomyJob & { scopeId?: string })[],
  snapshot?: readonly HarnessRun[],
  reviews?: JobReview[]
): Promise<AutonomyJobWithRuntime[]> {
  const pending = reviews ?? await listJobReviews(root);
  const runs = snapshot ?? await listAllRuns(root);
  const runningRunByJobId = new Map<string, string>();
  for (const run of runs) {
    if (run.status !== "running" || !run.taskId?.startsWith("autonomy:")) continue;
    runningRunByJobId.set(runLineage(run), run.id);
  }

  const inflight = new Set(inflightJobIds);
  return jobs.map((job) => {
    const lineage = job.scopeId ? `project:${job.scopeId}:${job.id}` : job.id;
    const activeRunId = runningRunByJobId.get(lineage);
    const isRunning = inflight.has(lineage) || Boolean(activeRunId);
    const review = pending.find(row => row.projectId === job.scopeId && row.jobId === job.id);
    return {
      ...job,
      isRunning,
      needsReview: Boolean(review),
      ...(review ? { reviewId: review.id } : {}),
      ...(activeRunId ? { activeRunId } : {})
    };
  });
}
