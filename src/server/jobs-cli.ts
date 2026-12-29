import { inspectJobDispatch, inspectRecoveryIntent, reconcileJobDispatch, type JobRecoveryTarget } from "../autonomy/job-recovery.ts";
import { attemptId } from "../autonomy/job-claims.ts";
import { pendingClickUpComment } from "../connectors/providers/clickup-sync-state.ts";
import { withStateWriteLease } from "../core/backup/coordination.ts";

const usage = "Usage: mission-control jobs inspect <job> [--project <id>]\n" +
  "       mission-control jobs reconcile <job> <committed|retry> <review-token> [--project <id>]";

export async function runJobsCommand(args: readonly string[], root: string): Promise<string> {
  const project = args.at(-2) === "--project";
  const values = project ? args.slice(0, -2) : args;
  const [action, jobId, decision, approval] = values;
  if (!jobId || !/^[\w-]+$/.test(jobId) ||
      !(action === "inspect" && values.length === 2 ||
        action === "reconcile" && values.length === 4 && (decision === "committed" || decision === "retry"))) {
    throw Error(usage);
  }
  const target: JobRecoveryTarget = project
    ? { role: "operator", scope: "project", jobId, projectId: args.at(-1)! }
    : { role: "operator", scope: "harness", jobId };

  return withStateWriteLease(root, "Job recovery", async () => {
    const lease = await inspectJobDispatch(root, target);
    if (!lease) {
      if (action === "inspect") return "No uncertain run to review.";
      throw Error("No matching run to reconcile.");
    }
    const comment = lease.key.lineage === "clickup-ticket-sync" ? await pendingClickUpComment(root) : undefined;
    if (comment && comment.attempt !== attemptId(lease)) throw Error("Pending comment belongs to another attempt.");
    const { token, valid, decision: recoveryDecision } = await inspectRecoveryIntent(root, lease, comment);
    if (!valid) throw Error("Pending comment changed. Inspect the current state before reconciling.");
    if (action === "inspect") return JSON.stringify({
      job: lease.key.lineage, occurrence: lease.key.occurrence, comment, token,
      ...(recoveryDecision ? { recoveryDecision } : {}),
      instruction: "Verify the external outcome. Choose committed if completed, retry only if no effect occurred.",
      usage
    }, null, 2);
    if (approval !== token || (decision !== "committed" && decision !== "retry") ||
        !await reconcileJobDispatch(root, target, lease, decision, token)) throw Error("Run changed. Inspect again.");
    return decision === "committed" ? "Completion recorded." : "Retry permitted.";
  });
}
