import { join } from "node:path";
import { stat } from "node:fs/promises";
import { pathExists, readJsonFile, safeRootPath } from "../core/infra/fs.ts";
import { getProject, projectDir } from "../core/projects/registry.ts";
import { isRunId } from "../core/tasks/run-id.ts";
import { listRuns } from "../core/tasks/runs.ts";
import { readStoredTasks } from "../core/tasks/store.ts";
import { readConnectionSnapshot } from "../connectors/store.ts";
import { pendingClickUpComment } from "../connectors/providers/clickup-sync-state.ts";
import type { JobReviewInspection } from "../shared/job-review-inspection.ts";
import { engineeringReviews, readClaimLease } from "../core/storage/claims.ts";
import { withJobClaims } from "./claim-store.ts";
import { attemptId, jobClaimKey, jobReviewId } from "./job-identity.ts";
import { listJobReviews } from "./runtime.ts";

// A resolved attempt is identifiable only while its generation is retained in the claims ledger.
async function wasResolved(root: string, id: string) {
  const { owner, effect } = jobClaimKey("*", "*");
  return withJobClaims(root, async tx => {
    const rows = await tx.all<{ scope: string; occurrence: string; generation: number }>(
      "SELECT scope, occurrence, generation FROM automation_claims WHERE status IN ('pending','committed') AND generation > 0"
    );
    return rows.some(row => {
      const [domain, storedOwner, lineage, storedEffect] = JSON.parse(row.scope);
      return domain === "engineering" && storedOwner === owner && storedEffect === effect &&
        jobReviewId({ lineage, occurrence: row.occurrence, generation: row.generation }) === id;
    });
  });
}

async function hasSummary(root: string, runId: string) {
  if (!isRunId(runId)) return false;
  const file = safeRootPath(root, `data/runs/${runId}/summary.md`);
  return stat(file).then(info => info.isFile(), () => false);
}

export async function inspectJobReview(root: string, id: string): Promise<JobReviewInspection> {
  if (!/^[a-f0-9]{64}$/.test(id)) return { status: "unavailable" };
  if (!await pathExists(root, join(root, "data/autonomy-claims"))) return { status: "unavailable" };
  const review = (await listJobReviews(root)).find(row => row.id === id);
  if (!review) return { status: await wasResolved(root, id) ? "resolved" : "unavailable" };
  const lease = await withJobClaims(root, async tx => {
    const { owner, effect } = jobClaimKey("*", "*");
    const attempts = await engineeringReviews(tx, owner, effect, Date.now());
    const attempt = attempts.find(row => jobReviewId(row) === id);
    return attempt ? readClaimLease(tx, jobClaimKey(attempt.lineage, attempt.occurrence)) : undefined;
  });
  if (!lease) return { status: "unavailable" };
  const digest = jobReviewId({ lineage: lease.key.lineage, occurrence: lease.key.occurrence, generation: lease.generation });
  if (digest !== id) return { status: "unavailable" };

  const project = review.projectId ? await getProject(root, review.projectId) : undefined;
  let inaccessible = Boolean(review.projectId && !project);
  const matchingRuns = inaccessible ? [] : (await listRuns(root, review.projectId)).filter(run =>
    run.projectId === review.projectId && run.autonomyAttempt?.id === attemptId(lease)
  );
  const runs = await Promise.all(matchingRuns.map(async run => ({
    id: run.id, status: run.status, startedAt: run.startedAt,
    artifacts: run.artifacts.includes("summary.md") && await hasSummary(root, run.id) ? ["summary.md"] : []
  })));
  const runIds = new Set(runs.map(run => run.id));
  const tasks = !review.projectId || inaccessible ? [] : (await readStoredTasks(root))
    .filter(task => task.projectId === review.projectId && Boolean(task.runId && runIds.has(task.runId)))
    .map(task => ({ id: task.id, title: task.title }));
  const debt = review.projectId && !inaccessible
    ? (await readJsonFile<{ id: string; title: string; capturedBy?: string }[]>(
        root, join(projectDir(root, review.projectId), "tech-debt.json"), []
      )).filter(item => item.capturedBy && runIds.has(item.capturedBy)).map(({ id, title }) => ({ id, title }))
    : [];
  const pending = review.jobId === "clickup-ticket-sync" ? await pendingClickUpComment(root) : undefined;
  const matching = pending?.attempt === attemptId(lease) ? pending : undefined;
  const connections = matching ? await readConnectionSnapshot(root) : undefined;
  const connectionId = matching?.connectionId ?? connections?.originalClickUpId;
  const account = connections?.connections.find(connection => connection.id === connectionId && connection.providerId === "clickup");
  const url = matching && /^[a-zA-Z0-9_-]+$/.test(matching.clickUpTaskId)
    ? `https://app.clickup.com/t/${encodeURIComponent(matching.clickUpTaskId)}` : undefined;
  if (matching && account?.status !== "connected") inaccessible = true;
  const occurrence = lease.key.occurrence;
  const due = occurrence.startsWith("due:") ? occurrence.slice(4) : undefined;
  return {
    status: inaccessible ? "inaccessible" : "pending",
    jobId: review.jobId, ...(review.projectId ? { projectId: review.projectId } : {}),
    scope: project?.name ?? (review.projectId ? review.projectId : account?.accountLabel ?? "Mission Control"),
    origin: due ? "scheduled" : occurrence.startsWith("manual:") ? "manual" : "unknown",
    ...(due && Number.isFinite(Date.parse(due)) ? { time: due } : runs[0]?.startedAt ? { time: runs[0].startedAt } : {}),
    evidence: runs.some(run => run.artifacts.length > 0) || matching || tasks.length || debt.length ? "available" : "missing",
    uncertainty: matching ? "The ClickUp comment may have been posted." : "Mission Control could not confirm the job outcome.",
    nextCheck: inaccessible ? "Restore access to the target to inspect this attempt."
      : matching ? `Check whether the ${matching.kind} comment is present on the ClickUp task.`
      : review.jobId === "clickup-ticket-sync" ? "No pending comment is recorded. Check the sync effects in ClickUp before retrying."
      : "Check the output and any work created by this attempt before retrying.",
    ...(matching ? { comment: { kind: matching.kind, taskId: matching.clickUpTaskId, ...(url ? { url } : {}) } } : {}),
    runs, tasks, debt
  };
}
