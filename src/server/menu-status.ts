import { listJobReviews } from "../autonomy/runtime.ts";
import { projectBacklogSnapshot } from "../connectors/project-backlog.ts";
import { listProviderConditions } from "../core/agents/provider-conditions.ts";
import { forgeReviewIsInactive } from "../core/merge-request/review-lifecycle.ts";
import { hasActiveReviewWork, reviewRequestsForTask } from "../core/tasks/review-identity.ts";
import { readStoredSettings } from "../core/settings.ts";
import { readRunBuckets } from "../core/tasks/runs.ts";
import { deriveLegacyStatus, isMergePending } from "../core/tasks/status.ts";
import { readStoredTasks } from "../core/tasks/store.ts";
import { readWorkflowFiles } from "../core/workflows/cache.ts";
import { DEFAULT_WORKFLOW_ID } from "../core/workflows/index.ts";

export async function menuAttention(root: string) {
  const [tasks, reviews, tools, backlog] = await Promise.all([
    readStoredTasks(root), listJobReviews(root), listProviderConditions(root, { queue: true, pageSize: 1 }),
    projectBacklogSnapshot(root)
  ]);
  if (reviews.length || tools.totalCount || backlog.groups.some(group => !group.deferred)) return "pending";
  let stale = backlog.connections.some(source => !source.coverage?.complete || !source.checkedAt ||
    !(Date.now() - Date.parse(source.checkedAt) <= 15 * 60_000)) ||
    backlog.connectionSnapshot.connections.some(c => ["github", "gitlab", "clickup"].includes(c.providerId) && c.status !== "connected");
  const [workflows, runs, { activityThresholds }] = await Promise.all([
    readWorkflowFiles(root), tasks.some(t => t.runId && !t.resolution) ? readRunBuckets(root, backlog.projects) : [], readStoredSettings(root)
  ]);
  const active = new Map(runs.filter(run => run.status === "running").map(run => [run.id, run.taskId]));
  const now = Date.now();
  for (const task of tasks) {
    if (!task.resolution && !task.blockedReason && !task.pausedAt && !task.interruptedAt &&
        task.runId && active.get(task.runId) === task.id) {
      const beat = task.lastProgressAt ?? task.startedAt;
      if ((beat && now - Date.parse(beat) >= activityThresholds.staleMs) ||
          (task.startedAt && now - Date.parse(task.startedAt) >= activityThresholds.longRunMs)) return "pending";
      continue;
    }
    if (reviewRequestsForTask(task).length) return "pending";
    if (!hasActiveReviewWork(task)) continue;
    if (isMergePending(task) || (task.forgeReview && !forgeReviewIsInactive(task) &&
      ["unknown", "changes_requested", "changes_requested_stale", "changes_requested_unverified"].includes(task.forgeReview.status))) return "pending";
    const workflow = workflows.get(task.workflowRun?.workflowId ?? DEFAULT_WORKFLOW_ID);
    if (!workflow) { stale = true; continue; }
    if (["blocked", "paused", "interrupted", "awaiting_operator", "awaiting_review"]
      .includes(deriveLegacyStatus(task, workflow))) return "pending";
  }
  return stale ? "stale" : "clear";
}
