import { randomUUID } from "node:crypto";
import { withCommitScope } from "../core/infra/commit.ts";
import {
  acquireClaim, claimStatus, engineeringBusy, enqueueClaim, markDispatched, readClaimLease, settleClaim, type ClaimKey, type Lease
} from "../core/storage/claims.ts";
import { readJsonFileLocked } from "../core/infra/fs.ts";
import { emitStateChange } from "../core/infra/state-bus.ts";
import { withJobClaims } from "./claim-store.ts";
import { clearAutonomyJobRunning, markAutonomyJobRunning } from "./runtime.ts";
import type { AutonomyJob, AutonomyRunResult } from "./job-types.ts";
import { appendRun } from "./job-metadata.ts";

export type JobInvocation = { scheduledAt?: string; requestId?: string };

const owner = "maintenance";
const effect = "handler";
const leaseMs = 60 * 60 * 1000;

export function jobClaimKey(lineage: string, occurrence: string): ClaimKey {
  return { domain: "engineering", owner, lineage, occurrence, effect };
}

export function manualRequest(value: unknown): JobInvocation | undefined {
  if (value === undefined) return {};
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? { requestId: value } : undefined;
}

export async function availableJob(root: string, lineage: string, scheduledAt: string) {
  return withJobClaims(root, async tx => {
    const now = Date.now();
    const key = jobClaimKey(lineage, "due:" + scheduledAt);
    return !(await engineeringBusy(tx, owner, lineage, effect, now)) && await claimStatus(tx, key, now) !== "committed";
  });
}

export function attemptId(lease: Lease) {
  return JSON.stringify([lease.key.lineage, lease.key.occurrence, lease.generation]);
}

function effectScope(root: string, lease: Lease) {
  return <T>(commit: () => Promise<T>) => withJobClaims(root, async tx => {
    const current = await readClaimLease(tx, lease.key);
    if (!current || current.generation !== lease.generation || current.expiresAt !== lease.expiresAt ||
        await claimStatus(tx, lease.key, Date.now()) !== "dispatched") {
      throw Error("Run is no longer current.");
    }
    return commit();
  });
}

interface Dispatch {
  root: string;
  lineage: string;
  invocation?: JobInvocation;
  file: string;
  current: () => Promise<AutonomyJob>;
  execute: (job: AutonomyJob) => Promise<AutonomyRunResult>;
  record: (result: AutonomyRunResult) => Promise<void>;
}

export async function runClaimedJob({
  root, file, lineage, invocation = {}, current, execute, record
}: Dispatch): Promise<AutonomyRunResult> {
  const { scheduledAt, requestId } = invocation;
  if (!manualRequest(requestId)) throw Error("Invalid job request ID");
  const key = jobClaimKey(lineage, scheduledAt === undefined ? "manual:" + (requestId ?? randomUUID()) : "due:" + scheduledAt);
  const selected = await current();
  const admitted = await withJobClaims(root, tx =>
    readJsonFileLocked(root, file, [] as AutonomyJob[], async jobs => {
      const job = jobs.find(row => row.id === selected.id);
      if (job?.status !== "active") throw Error(`Job is not active: ${lineage}`);
      const now = Date.now();
      if (scheduledAt !== undefined && (job.runMode !== "automatic" ||
          job.nextRunAt !== scheduledAt || !(Date.parse(scheduledAt) <= now))) return;
      if (await engineeringBusy(tx, owner, lineage, effect, now)) return;
      await enqueueClaim(tx, key, now);
      const lease = await acquireClaim(tx, key, now, leaseMs);
      if (!lease || !await markDispatched(tx, lease, now)) return;
      return { lease, job };
    })
  );
  const blocked = (summary: string): AutonomyRunResult =>
    ({ jobId: lineage, status: "blocked", proposalsCreated: 0, summary });
  if (!admitted) return blocked("This job is already handled, awaiting review or no longer due.");

  markAutonomyJobRunning(lineage);
  emitStateChange(["autonomy"]);
  try {
    let result: AutonomyRunResult;
    let uncertain = false;
    try {
      result = await withCommitScope(effectScope(root, admitted.lease), attemptId(admitted.lease), () => execute(admitted.job));
    } catch (error) {
      uncertain = true;
      const message = error instanceof Error ? error.message : String(error);
      result = blocked(`Job ${lineage} failed: ${message}. Check the outcome before retrying.`);
    }
    const accepted = await withJobClaims(root, async tx => {
      if (!await settleClaim(tx, admitted.lease, Date.now(), uncertain ? "uncertain" : "committed")) return false;
      // Retain the writer lock across the projections. On an interrupted projection
      // the dispatched marker survives and forces reconciliation before another run.
      if (!uncertain) await record(result);
      await appendRun(root, lineage, result);
      return true;
    });
    return accepted ? result : blocked("The run expired. Check its outcome before retrying.");
  } finally {
    clearAutonomyJobRunning(lineage);
    emitStateChange(["autonomy"]);
  }
}
