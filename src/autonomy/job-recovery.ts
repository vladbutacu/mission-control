import { createHash, randomUUID } from "node:crypto";
import type { Transaction } from "../core/storage/transactions.ts";
import { reconcileAgentRun } from "./job-effect-recovery.ts";
import { clickUpRecoveryReceipt, pendingClickUpComment, reconcileComment } from "../connectors/providers/clickup-sync-state.ts";
import { updateJsonFile } from "../core/infra/fs.ts";
import { projectJobsPath, scopedJobId } from "../core/projects/scoped-autonomy.ts";
import { acquireClaim, enqueueClaim, markDispatched, settleClaim, reconcileClaim, uncertainEngineeringLease, type Lease } from "../core/storage/claims.ts";
import { withJobClaims } from "./claim-store.ts";
import { attemptId, jobClaimKey, jobReviewId } from "./job-identity.ts";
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

function recoveryToken(lease: Lease, comment: Awaited<ReturnType<typeof pendingClickUpComment>>) {
  return createHash("sha256").update(JSON.stringify([lease.key.domain, lease.key.owner, lease.key.lineage, lease.key.occurrence, lease.key.effect, lease.generation, lease.expiresAt, comment])).digest("hex");
}

type Decision = "committed" | "retry";

async function pendingEffect(root: string, lineage: string) {
  return lineage === "clickup-ticket-sync" ? pendingClickUpComment(root) : undefined;
}

async function ensureDecisions(tx: Transaction) {
  await tx.run("CREATE TABLE IF NOT EXISTS job_recovery_outcomes (id TEXT PRIMARY KEY, token TEXT NOT NULL, decision TEXT NOT NULL)");
  await tx.run("CREATE TABLE IF NOT EXISTS job_recovery_decisions (id TEXT PRIMARY KEY, token TEXT NOT NULL, decision TEXT NOT NULL)");
}

async function matchesIntent(root: string, lease: Lease, comment: Awaited<ReturnType<typeof pendingClickUpComment>>,
  intent: { token: string; decision: Decision }) {
  if (comment && comment.attempt !== attemptId(lease)) return false;
  if (recoveryToken(lease, comment) === intent.token) return true;
  if (comment || lease.key.lineage !== "clickup-ticket-sync") return false;
  const receipt = await clickUpRecoveryReceipt(root, attemptId(lease));
  return receipt?.token === intent.token && receipt.decision === intent.decision;
}

export async function inspectRecoveryIntent(root: string, lease: Lease, comment: Awaited<ReturnType<typeof pendingClickUpComment>>):
  Promise<{ token: string; decision?: Decision; valid: boolean }> {
  return withJobClaims(root, async tx => {
    const tables = await tx.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'job_recovery_decisions'");
    if (!tables.length) return { token: recoveryToken(lease, comment), valid: true };
    const id = jobReviewId({ lineage: lease.key.lineage, occurrence: lease.key.occurrence, generation: lease.generation });
    const [intent] = await tx.all<{ token: string; decision: Decision }>("SELECT token, decision FROM job_recovery_decisions WHERE id = ?", [id]);
    return intent ? { ...intent, valid: await matchesIntent(root, lease, comment, intent) }
      : { token: recoveryToken(lease, comment), valid: true };
  });
}

export async function reconcileJobDispatch(
  root: string, target: JobRecoveryTarget, lease: Lease, decision: Decision, expectedToken?: string
) {
  const { lineage, file, jobId } = destination(root, target);
  const { occurrence, domain, owner, effect } = lease.key;
  const key = jobClaimKey(lineage, occurrence);
  if (domain !== key.domain || owner !== key.owner || effect !== key.effect || lineage !== lease.key.lineage ||
      decision !== "committed" && decision !== "retry") return false;
  const { generation, expiresAt } = lease;
  const id = jobReviewId({ lineage, occurrence, generation });
  const matches = (current: Lease | undefined): current is Lease => Boolean(current &&
    current.key.occurrence === occurrence && current.generation === generation && current.expiresAt === expiresAt);
  // Persist the choice before changing projections. A restart can replay the same choice.
  const admitted = await withJobClaims(root, async tx => {
    await ensureDecisions(tx);
    const current = await uncertainEngineeringLease(tx, owner, lineage, effect, Date.now());
    if (!matches(current)) return false;
    const comment = await pendingEffect(root, lineage);
    if (comment && comment.attempt !== attemptId(current)) return false;
    const [intent] = await tx.all<{ token: string; decision: Decision }>(
      "SELECT token, decision FROM job_recovery_decisions WHERE id = ?", [id]);
    if (intent) return intent.decision === decision && (!expectedToken || expectedToken === intent.token) &&
      await matchesIntent(root, current, comment, intent);
    const token = recoveryToken(current, comment);
    if (expectedToken && expectedToken !== token) return false;
    await tx.run("INSERT INTO job_recovery_decisions (id, token, decision) VALUES (?, ?, ?)", [id, token, decision]);
    return true;
  });
  if (!admitted) return false;
  return withJobClaims(root, async tx => {
    const current = await uncertainEngineeringLease(tx, owner, lineage, effect, Date.now());
    if (!matches(current)) return false;
    const comment = await pendingEffect(root, lineage);
    const [intent] = await tx.all<{ token: string; decision: Decision }>(
      "SELECT token, decision FROM job_recovery_decisions WHERE id = ?", [id]);
    if (!intent || intent.decision !== decision || !await matchesIntent(root, current, comment, intent)) return false;
    await reconcileAgentRun(root, current);
    if (lineage === "clickup-ticket-sync") await reconcileComment(root, attemptId(current), decision, { expected: comment, token: intent.token });
    if (decision === "committed" && (occurrence.startsWith("due:") || occurrence.startsWith("manual:"))) {
      const due = occurrence.slice(4);
      await updateJsonFile<AutonomyJob[]>(root, file, [], jobs => jobs.map(job => {
        if (job.id !== jobId) return job;
        if (occurrence.startsWith("manual:")) {
          if (job.lastStatus !== "blocked") return job;
          return { ...job, lastStatus: "completed", lastSummary: "Operator confirmed completion.", lastRunAt: new Date().toISOString() };
        }
        if (job.nextRunAt !== due) return job;
        return recordRun(job, {
          jobId, status: "completed", proposalsCreated: 0, summary: "Operator confirmed completion."
        });
      }));
    }
    if (!await reconcileClaim(tx, current, Date.now(), decision)) return false;
    await tx.run("INSERT INTO job_recovery_outcomes (id, token, decision) VALUES (?, ?, ?)", [id, intent.token, decision]);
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

export async function inspectRecoveryOutcome(root: string, id: string) {
  return withJobClaims(root, async tx => {
    const tables = await tx.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'job_recovery_outcomes'");
    if (!tables.length) return undefined;
    const [outcome] = await tx.all<{ token: string; decision: Decision }>(
      "SELECT token, decision FROM job_recovery_outcomes WHERE id = ?", [id]);
    return outcome;
  });
}
