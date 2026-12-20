import { randomUUID } from "node:crypto";
import { reconcileAgentRun } from "./job-effect-recovery.ts";
import { pendingClickUpComment, reconcileComment } from "../connectors/providers/clickup-sync-state.ts";
import { updateJsonFile } from "../core/infra/fs.ts";
import { projectJobsPath, scopedJobId } from "../core/projects/scoped-autonomy.ts";
import { acquireClaim, enqueueClaim, markDispatched, settleClaim, reconcileClaim, uncertainEngineeringLease, type Lease } from "../core/storage/claims.ts";
import { withJobClaims } from "./claim-store.ts";
import { attemptId, jobClaimKey } from "./job-claims.ts";
import { recordRun } from "./job-metadata.ts";
import { jobsPath, type AutonomyJob } from "./job-types.ts";

export type JobRecoveryTarget = { role: "operator"; jobId: string } & (
  | { scope: "harness"; projectId?: never }
  | { scope: "project"; projectId: string }
);

function destination(root: string, target: JobRecoveryTarget) {
  const { jobId, projectId } = target;
  if (target.role !== "operator") throw Error("Operator required");
  if (target.scope === "harness" && projectId === undefined && !jobId.startsWith("project:")) {
    return { lineage: jobId, file: jobsPath(root), jobId };
  }
  if (target.scope === "project" && typeof projectId === "string" && /^[a-zA-Z0-9_-]+$/.test(projectId)) {
    return { lineage: scopedJobId(projectId, jobId), file: projectJobsPath(root, projectId), jobId };
  }
  throw Error("Invalid job scope");
}

export async function inspectJobDispatch(root: string, target: JobRecoveryTarget) {
  const { lineage } = destination(root, target);
  const { owner, effect } = jobClaimKey(lineage, "*");
  return withJobClaims(root, tx => uncertainEngineeringLease(tx, owner, lineage, effect, Date.now()));
}

export async function reconcileJobDispatch(
  root: string, target: JobRecoveryTarget, lease: Lease, decision: "committed" | "retry"
) {
  const { lineage, file, jobId } = destination(root, target);
  const { occurrence, domain, owner, effect } = lease.key;
  const key = jobClaimKey(lineage, occurrence);
  if (domain !== key.domain || owner !== key.owner || effect !== key.effect || lineage !== lease.key.lineage) return false;
  const { generation, expiresAt } = lease;
  return withJobClaims(root, async tx => {
    const now = Date.now();
    const current = await uncertainEngineeringLease(tx, owner, lineage, effect, now);
    if (!current || current.key.occurrence !== occurrence || current.generation !== generation ||
        current.expiresAt !== expiresAt || !await reconcileClaim(tx, current, now, decision)) return false;
    await reconcileAgentRun(root, current);
    if (lineage === "clickup-ticket-sync") await reconcileComment(root, attemptId(lease), decision);
    if (decision === "committed" && occurrence.startsWith("due:")) {
      const due = occurrence.slice(4);
      await updateJsonFile<AutonomyJob[]>(root, file, [], jobs => jobs.map(job => {
        if (job.id !== jobId || job.nextRunAt !== due) return job;
        return recordRun(job, {
          jobId, status: "completed", proposalsCreated: 0, summary: "Operator confirmed completion."
        });
      }));
    }
    return true;
  });
}

// Archives exclude the installation ledger. Rebind the pending POST to a fresh,
// uncertain claim before publishing the restored root, without sending anything.
export async function restorePendingComment(stage: string) {
  await pendingClickUpComment(stage, () => withJobClaims(stage, async tx => {
    const key = jobClaimKey("clickup-ticket-sync", "restore:" + randomUUID());
    const now = Date.now();
    await enqueueClaim(tx, key, now);
    const lease = await acquireClaim(tx, key, now, 1);
    if (!lease || !await markDispatched(tx, lease, now) || !await settleClaim(tx, lease, now, "uncertain")) {
      throw Error("Could not restore pending ClickUp comment.");
    }
    return attemptId(lease);
  }));
}
