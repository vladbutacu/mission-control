import { inspectJobDispatch, reconcileJobDispatch, type JobRecoveryTarget } from "./job-recovery.ts";
import type { JobReviewInspection } from "../shared/job-review-inspection.ts";
import { jobReviewId } from "./job-identity.ts";
import { inspectJobReview } from "./job-review-inspection.ts";

function targetFor(review: { jobId: string; projectId?: string }): JobRecoveryTarget {
  return review.projectId
    ? { role: "operator", scope: "project", projectId: review.projectId, jobId: review.jobId }
    : { role: "operator", scope: "harness", jobId: review.jobId };
}

export async function inspectJobResolution(root: string, id: string): Promise<JobReviewInspection> {
  return inspectJobReview(root, id);
}

export async function resolveJobReview(
  root: string, id: string, role: string, token: string, decision: string, evidence: string
) {
  if (role !== "operator" || !(decision === "committed" && evidence === "completed" ||
      decision === "retry" && evidence === "no_effect") || !/^[a-f0-9]{64}$/.test(token)) return false;
  const review = await inspectJobReview(root, id);
  if (review.status !== "pending") return false;
  const target = targetFor(review);
  const lease = await inspectJobDispatch(root, target);
  if (!lease) return false;
  if (jobReviewId({ lineage: lease.key.lineage, occurrence: lease.key.occurrence, generation: lease.generation }) !== id) return false;
  return reconcileJobDispatch(root, target, lease, decision as "committed" | "retry", token);
}
