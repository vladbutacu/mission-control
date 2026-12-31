import { readFile } from "node:fs/promises";
import path from "node:path";
import { listJobReviewsReadOnly } from "../autonomy/runtime.ts";
import { projectBacklogSnapshot } from "../connectors/project-backlog.ts";
import { hasQueuedProviderConditionsReadOnly } from "../core/agents/provider-conditions.ts";
import { hasActiveReviewWork } from "../core/tasks/review-identity.ts";
import { DEFAULT_HARNESS_SETTINGS, readStoredSettingsStrict } from "../core/settings.ts";
import { isMergePending } from "../core/tasks/status.ts";
import type { HarnessTask } from "../core/types.ts";
import { readWorkflowFiles } from "../core/workflows/cache.ts";
import { DEFAULT_WORKFLOW_ID } from "../core/workflows/index.ts";
import { listInflightTaskIds } from "../runtime/sessions.ts";
import { needsArtifactReview, needsForgeReview, needsPlanReview, replyOrReviewStatus } from "../shared/attention-classification.ts";
import { taskIsProcessing } from "../shared/task-processing.ts";

export async function menuAttention(root: string) {
  const [taskResult, reviewResult, tools, backlog] = await Promise.all([
    readMenuTasks(root)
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
    if (!task.resolution && (task.blockedReason || task.pausedAt || task.interruptedAt)) {
      pending = true;
      continue;
    }
    const workflow = workflows.value.get(task.workflowRun?.workflowId ?? DEFAULT_WORKFLOW_ID);
    if (!workflow) { stale = true; continue; }
    if (replyOrReviewStatus(task, workflow)) pending = true;
  }
  if (pending) return stale ? "pending-incomplete" : "pending";
  return stale ? "stale" : "clear";
}

async function readMenuTasks(root: string): Promise<{ tasks: HarnessTask[]; incomplete: boolean }> {
  const value: unknown = JSON.parse(await readFile(path.join(root, "data/state/tasks.json"), "utf8"));
  if (!Array.isArray(value)) throw new Error("Invalid task store");
  const tasks = value.filter(isMenuTask);
  return { tasks, incomplete: tasks.length !== value.length };
}

function isMenuTask(value: unknown): value is HarnessTask {
  if (!isRecord(value)) return false;
  const task = value;
  const run = task["workflowRun"];
  if (run !== undefined && (!isRecord(run) || typeof run["workflowId"] !== "string" ||
      typeof run["currentStepId"] !== "string" || !isRecord(run["stepApprovals"]) ||
      !optionalStatus(run["planDecision"], ["pending", "approved", "changes_requested"]) ||
      (run["completedSteps"] !== undefined && (!Array.isArray(run["completedSteps"]) ||
        run["completedSteps"].some(step => typeof step !== "string"))))) return false;
  if (!optionalStatus(task["forgeReview"], ["ready", "changes_requested", "changes_requested_stale",
    "changes_requested_unverified", "not_ready", "unknown"]) ||
      !optionalStatus(task["artifactHandoff"], ["pending", "acknowledged"]) ||
      (task["upstream"] !== undefined && (!isRecord(task["upstream"]) ||
        (task["upstream"]["closedAt"] !== undefined && typeof task["upstream"]["closedAt"] !== "string")))) return false;
  if (task["messages"] !== undefined && (!Array.isArray(task["messages"]) ||
      task["messages"].some(message => !isRecord(message) || typeof message["author"] !== "string" || typeof message["body"] !== "string"))) return false;
  if (["blockedReason", "pausedAt", "interruptedAt", "runId", "startedAt", "lastProgressAt"].some(
    key => task[key] !== undefined && typeof task[key] !== "string"
  )) return false;
  if (["startedAt", "lastProgressAt"].some(key =>
    typeof task[key] === "string" && !Number.isFinite(Date.parse(task[key]))
  )) return false;
  return typeof task["id"] === "string" && typeof task["title"] === "string" && typeof task["agent"] === "string" &&
    Array.isArray(task["links"]) && (task["resolution"] === undefined ||
      ["completed", "cancelled", "superseded", "wont_do"].includes(task["resolution"] as string));
}

function optionalStatus(value: unknown, statuses: string[]): boolean {
  return value === undefined || (isRecord(value) && typeof value["status"] === "string" && statuses.includes(value["status"]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
