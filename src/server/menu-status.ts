import { readFile } from "node:fs/promises";
import path from "node:path";
import { listJobReviewsReadOnly } from "../autonomy/runtime.ts";
import { projectBacklogSnapshot } from "../connectors/project-backlog.ts";
import { hasQueuedProviderConditionsReadOnly } from "../core/agents/provider-conditions.ts";
import { hasActiveReviewWork } from "../core/tasks/review-identity.ts";
import { DEFAULT_HARNESS_SETTINGS, readStoredSettingsStrict } from "../core/settings.ts";
import { deriveLegacyStatus, isMergePending } from "../core/tasks/status.ts";
import type { HarnessTask } from "../core/types.ts";
import { readWorkflowFiles } from "../core/workflows/cache.ts";
import { DEFAULT_WORKFLOW_ID } from "../core/workflows/index.ts";
import { listInflightTaskIds } from "../runtime/sessions.ts";
import { needsArtifactReview, needsForgeReview, needsPlanReview } from "../shared/attention-classification.ts";
import { taskIsProcessing } from "../shared/task-processing.ts";

export async function menuAttention(root: string) {
  const [taskResult, reviewResult, tools, backlog] = await Promise.all([
    readMenuTasks(root).then(tasks => ({ tasks, incomplete: false }))
      .catch(() => ({ tasks: [], incomplete: true })),
    listJobReviewsReadOnly(root).then(reviews => ({ reviews, incomplete: false }))
      .catch(() => ({ reviews: [], incomplete: true })),
    hasQueuedProviderConditionsReadOnly(root).then(pending => ({ pending, incomplete: false }))
      .catch(() => ({ pending: false, incomplete: true })),
    projectBacklogSnapshot(root, { strictProjects: true }).catch(() => undefined)
  ]);
  let pending = !!(reviewResult.reviews.length || tools.pending || backlog?.groups.some(group => !group.deferred));
  const { tasks } = taskResult;
  let stale = taskResult.incomplete || reviewResult.incomplete || tools.incomplete || !backlog || backlog.connections.some(source => !source.coverage?.complete || !source.checkedAt ||
    !(Date.now() - Date.parse(source.checkedAt) <= 15 * 60_000)) ||
    backlog.connectionSnapshot.connections.some(c => ["github", "gitlab", "clickup"].includes(c.providerId) && c.status !== "connected");
  const [workflows, settings] = await Promise.all([
    readWorkflowFiles(root).then(value => ({ value, incomplete: false }))
      .catch(() => ({ value: new Map(), incomplete: true })),
    readStoredSettingsStrict(root).then(value => ({ value, incomplete: false }))
      .catch(() => ({ value: DEFAULT_HARNESS_SETTINGS, incomplete: true }))
  ]);
  stale ||= settings.incomplete || workflows.incomplete;
  const { activityThresholds } = settings.value;
  const inflight = listInflightTaskIds();
  const active = new Set(inflight);
  const now = Date.now();
  for (const task of tasks) {
    if (needsArtifactReview(task)) { pending = true; continue; }
    if (taskIsProcessing(task)) continue;
    if (needsPlanReview(task) || needsForgeReview(task) || (hasActiveReviewWork(task) && isMergePending(task))) { pending = true; continue; }
    if (!task.resolution && !task.blockedReason && !task.pausedAt && !task.interruptedAt &&
        active.has(task.id)) {
      const beat = task.lastProgressAt ?? task.startedAt;
      if ((beat && now - Date.parse(beat) >= activityThresholds.staleMs) ||
          (task.startedAt && now - Date.parse(task.startedAt) >= activityThresholds.longRunMs)) pending = true;
      continue;
    }
    if (!hasActiveReviewWork(task)) continue;
    const workflow = workflows.value.get(task.workflowRun?.workflowId ?? DEFAULT_WORKFLOW_ID);
    if (!workflow) { stale = true; continue; }
    if (["blocked", "paused", "interrupted", "awaiting_operator", "awaiting_review"]
      .includes(deriveLegacyStatus(task, workflow, inflight))) pending = true;
  }
  if (pending) return stale ? "pending-incomplete" : "pending";
  return stale ? "stale" : "clear";
}

async function readMenuTasks(root: string): Promise<HarnessTask[]> {
  const value: unknown = JSON.parse(await readFile(path.join(root, "data/state/tasks.json"), "utf8"));
  if (!Array.isArray(value) || value.some(task => !task || typeof task !== "object" || typeof task.id !== "string")) {
    throw new Error("Invalid task store");
  }
  return value as HarnessTask[];
}
