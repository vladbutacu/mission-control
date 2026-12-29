import { hasSummary } from "./job-review-inspection.ts";
import { listAutonomyJobs, runAutonomyJob } from "./jobs.ts";
import { listProjectJobs, runProjectJob, scopedJobId } from "../core/projects/scoped-autonomy.ts";
import { getProject } from "../core/projects/registry.ts";
import { listRuns } from "../core/tasks/runs.ts";
import { readJsonFile } from "../core/infra/fs.ts";
import { autonomyRunsPath } from "./job-types.ts";
import type { RecordedAutonomyRun } from "./job-metadata.ts";
import { listJobReviews } from "./runtime.ts";
import { jobClaimKey } from "./job-identity.ts";
import { withJobClaims } from "./claim-store.ts";
import { claimStatus, engineeringBusy } from "../core/storage/claims.ts";
import { manualRequest } from "./job-claims.ts";
import type { FailedJobInspection, FailedJobTarget } from "../shared/failed-job.ts";

function lineageFor({ jobId, projectId }: FailedJobTarget) {
  if (!/^[a-zA-Z0-9_-]+$/.test(jobId) || projectId !== undefined && !/^[a-zA-Z0-9_-]+$/.test(projectId)) {
    throw Error("Invalid job scope.");
  }
  return projectId ? scopedJobId(projectId, jobId) : jobId;
}

export async function inspectFailedJob(root: string, target: FailedJobTarget): Promise<FailedJobInspection> {
  const lineage = lineageFor(target);
  const project = target.projectId ? await getProject(root, target.projectId) : undefined;
  if (target.projectId && !project) throw Error("Project not found.");
  const jobs = target.projectId ? await listProjectJobs(root, target.projectId) : await listAutonomyJobs(root);
  const job = jobs.find(row => row.id === target.jobId);
  if (!job) throw Error("Job not found.");
  const [reviews, runs, recorded, busy] = await Promise.all([
    listJobReviews(root), listRuns(root, target.projectId),
    readJsonFile<RecordedAutonomyRun[]>(root, autonomyRunsPath(root), []),
    withJobClaims(root, tx => {
      const { owner, effect } = jobClaimKey(lineage, "*");
      return engineeringBusy(tx, owner, lineage, effect, Date.now());
    })
  ]);
  const review = reviews.find(row => row.jobId === target.jobId && row.projectId === target.projectId);
  const records = recorded.filter(row => row.jobId === lineage);
  const attempts = new Map(runs.filter(run => run.autonomyAttempt && run.status === "blocked")
    .map(run => [run.autonomyAttempt!.id, run]));
  const latestRecord = records[0];
  const latest = latestRecord?.status === "blocked" && latestRecord.summary === job.lastSummary && latestRecord.attemptId
    ? attempts.get(latestRecord.attemptId) : undefined;
  const history = await Promise.all(records.filter(row => row.status === "blocked").map(async row => {
    const run = row.attemptId ? attempts.get(row.attemptId) : undefined;
    const available = run?.artifacts.includes("summary.md") && await hasSummary(root, run.id);
    return { reason: row.summary, ...(available && run ? { runId: run.id } : {}) };
  }));
  const reason = job.lastSummary ?? "No result was recorded.";
  const result: FailedJobInspection = {
    action: "none", reason, history,
    ...(job.lastRunAt ? { time: job.lastRunAt } : {}),
    ...(job.lastStatus ? { lastStatus: job.lastStatus } : {})
  };
  if (latest && job.lastStatus === "blocked") {
    result.run = { id: latest.id, startedAt: latest.startedAt, artifacts: history[0]?.runId === latest.id ? ["summary.md"] : [],
      ...(latest.blockedReason ? { reason: latest.blockedReason } : {}) };
  }
  if (/Check (?:routing settings in )?Settings → Agents|No eligible model pool/i.test(reason)) result.correction = "agents";
  else if (target.projectId && /(?:repo(?:sitory)?|worktree)(?: path| directory| checkout)? (?:is )?(?:unavailable|not found|missing)/i.test(reason)) result.correction = "project";
  if (review) { result.action = "review"; result.reviewId = review.id; }
  else if (busy) result.action = "running";
  else if (job.status !== "active" || project && project.status !== "active") result.action = "paused";
  else if (job.lastStatus === "blocked") result.action = "run";
  return result;
}

export async function runFailedJobAgain(root: string, target: FailedJobTarget, requestId: string, expectedFailureAt?: string) {
  const lineage = lineageFor(target);
  if (typeof requestId !== "string" || !manualRequest(requestId)) throw Error("Invalid job request ID.");
  const status = await withJobClaims(root, tx => claimStatus(tx, jobClaimKey(lineage, "manual:" + requestId), Date.now()));
  if (status === "committed") return { jobId: target.jobId, status: "blocked" as const, summary: "This request was already handled. Refresh the job status.", proposalsCreated: 0 };
  const inspection = await inspectFailedJob(root, target);
  if (inspection.action !== "run" || !inspection.time || expectedFailureAt !== undefined && inspection.time !== expectedFailureAt) throw Error("This job cannot be rerun. Refresh its status and review the outcome.");
  const invocation = { requestId };
  return target.projectId
    ? runProjectJob(root, target.projectId, target.jobId, { ...invocation, expectedFailureAt: inspection.time })
    : runAutonomyJob(root, target.jobId, invocation, inspection.time);
}
