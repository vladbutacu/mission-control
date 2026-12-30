import { prioritize } from "./priorities.js";
import type { AssignmentGroup } from "../../../shared/source-assignment.ts";
import { hasActiveReviewWork } from "../../../core/tasks/review-identity.ts";
import { forgeReviewIsInactive } from "../../../core/merge-request/review-lifecycle.ts";
import { liveness } from "@ui/app/state.js";
import { isMergePending, taskIsProcessing, uiLegacyStatus } from "@ui/app/task-status.js";
import { ATTENTION_ICON, type AttentionKind } from "@ui/shared/attention.js";
import type { JobReview } from "../../../shared/job-review.js";
import type { ProviderConditionEntry } from "../../../core/agents/provider-conditions.js";
import type { HarnessTask } from "@ui/app/types.js";

export type AttentionSectionId =
  | "blocked"
  | "plan_review"
  | "artifact_review"
  | "forge_review"
  | "awaiting"
  | "merge"
  | "stalled"
  | "job_review"
  | "tools"
  | "resumable";

/** Heading, colour kind and icon for each group. Array order is the order on Home: most urgent first. */
export const ATTENTION_GROUPS: ReadonlyArray<{ id: AttentionSectionId; title: string; kind: AttentionKind; icon: string }> = [
  { id: "blocked", title: "Blocked", kind: "blocked", icon: "ban" },
  { id: "plan_review", title: "Approve plan", kind: "plan", icon: "plan" },
  { id: "artifact_review", title: "Review deliverable", kind: "review", icon: "package" },
  { id: "forge_review", title: "Review pull request", kind: "review", icon: "pull-request" },
  { id: "awaiting", title: "Reply", kind: "reply", icon: "reply" },
  { id: "merge", title: "Merge", kind: "merge", icon: "merge" },
  { id: "stalled", title: "Stalled", kind: "degraded", icon: "clock" },
  { id: "job_review", title: "Review background job", kind: "review", icon: ATTENTION_ICON.review },
  { id: "tools", title: "Tools", kind: "degraded", icon: "wrench" },
  { id: "resumable", title: "Resume", kind: "idle", icon: "pause" }
];

export function attentionGroup(id: AttentionSectionId) {
  return ATTENTION_GROUPS.find((group) => group.id === id)!;
}

export interface AttentionSection {
  id: AttentionSectionId;
  title: string;
  tasks: HarnessTask[];
}

/**
 * Merge-pending tickets, closed-without-merge first (needs operator action), then
 * recency. Powers the "Needs merge" section of the homepage.
 */
export function awaitingMergeTasks(tasks: HarnessTask[]): HarnessTask[] {
  return tasks
    .filter(task => hasActiveReviewWork(task) && isMergePending(task))
    .sort((a, b) => {
      const aClosed = a.mergeRequest?.state === "closed" ? 0 : 1;
      const bClosed = b.mergeRequest?.state === "closed" ? 0 : 1;
      if (aClosed !== bClosed) return aClosed - bClosed;
      return (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
    });
}

/** Tone for an awaiting-merge row: closed-without-merge needs operator action most. */
export function mergeAttentionState(task: HarnessTask): { label: string; tone: "open" | "closed" } {
  if (task.mergeRequest?.state === "closed") {
    return { label: "Closed without merge", tone: "closed" };
  }
  return { label: "Awaiting merge", tone: "open" };
}

function byUpdatedDesc(a: HarnessTask, b: HarnessTask): number {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
}

export function forgeReviewSection(tasks: HarnessTask[]): AttentionSection {
  return {
    id: "forge_review",
    title: attentionGroup("forge_review").title,
    tasks: tasks.filter((task) =>
      hasActiveReviewWork(task) && !forgeReviewIsInactive(task) && (
        task.forgeReview?.status === "ready" ||
        task.forgeReview?.status === "changes_requested" ||
        task.forgeReview?.status === "changes_requested_stale" ||
        task.forgeReview?.status === "changes_requested_unverified" ||
        task.forgeReview?.status === "unknown"
      )
    )
  };
}

/**
 * The Needs you queue: what waits on the operator, most urgent group first.
 * A task appears in at most one group (priority: plan, deliverable, pull
 * request, merge, blocked, stalled, reply, resume). Running work is not asked
 * of anyone and comes from {@link runningTasks}.
 */
export function attentionSections(allTasks: HarnessTask[]): AttentionSection[] {
  const artifactReview = allTasks.filter((task) =>
    task.resolution === "completed" && !task.mergeRequest && task.artifactHandoff?.status === "pending"
  );
  const claimed = new Set(artifactReview.map((task) => task.id));

  const tasks = allTasks.filter((task) => hasActiveReviewWork(task) && !taskIsProcessing(task));
  const planReview = tasks.filter((task) => task.workflowRun?.planDecision?.status === "pending");
  for (const task of planReview) claimed.add(task.id);

  const forgeReview = forgeReviewSection(tasks.filter((task) => !claimed.has(task.id)));
  for (const task of forgeReview.tasks) claimed.add(task.id);

  const merge = awaitingMergeTasks(tasks).filter((task) => !claimed.has(task.id));
  for (const task of merge) claimed.add(task.id);

  const take = (predicate: (task: HarnessTask) => boolean): HarnessTask[] => {
    const taken = tasks.filter((task) => !claimed.has(task.id) && predicate(task)).sort(byUpdatedDesc);
    for (const task of taken) claimed.add(task.id);
    return taken;
  };

  const byId: Partial<Record<AttentionSectionId, HarnessTask[]>> = {
    artifact_review: artifactReview,
    plan_review: planReview,
    forge_review: forgeReview.tasks,
    merge,
    blocked: take((task) => uiLegacyStatus(task) === "blocked"),
    stalled: take((task) => liveness(task)?.level === "stale"),
    awaiting: take((task) => {
      const status = uiLegacyStatus(task);
      return status === "awaiting_operator" || status === "awaiting_review";
    }),
    resumable: take((task) => {
      const status = uiLegacyStatus(task);
      return status === "paused" || status === "interrupted";
    })
  };

  return ATTENTION_GROUPS
    .map((group) => ({ id: group.id, title: group.title, tasks: prioritize(group.id, byId[group.id] ?? []) }))
    .filter((section) => section.tasks.length > 0);
}

/** Tickets an agent is working on, newest first. Those that are stalled or need you are in the queue instead. */
export function runningTasks(tasks: HarnessTask[], sections = attentionSections(tasks)): HarnessTask[] {
  const queued = new Set(sections.flatMap((section) => section.tasks.map((task) => task.id)));
  return tasks.filter((task) => !queued.has(task.id) && uiLegacyStatus(task) === "running").sort(byUpdatedDesc);
}

export function attentionQueue(tasks: HarnessTask[], reviews: JobReview[] = [], tools: ProviderConditionEntry[] = [],
  groups: AssignmentGroup[] = []) {
  const sources = [...new Map(groups.filter(group => !group.deferred).map(g => [g.id, g])).values()];
  reviews = [...new Map(reviews.map(r => [JSON.stringify([r.projectId, r.jobId, r.id]), r])).values()];
  tools = [...new Map(tools.map(t => [t.id, t])).values()];
  const sections = attentionSections(tasks);
  const total = sections.reduce((sum, section) => sum + section.tasks.length, 0) + reviews.length + tools.length + sources.length;
  return { sections, reviews, tools, sources, total };
}

/** The one group a ticket sits in right now (same word, colour and icon as its Home row), or Running, or none. */
export function attentionFor(task: HarnessTask): { title: string; kind: AttentionKind; icon: string } | null {
  const section = attentionSections([task])[0];
  if (section) return attentionGroup(section.id);
  if (uiLegacyStatus(task) === "running") return { title: taskIsProcessing(task) ? "Processing" : "Running", kind: "running", icon: "spinner" };
  return null;
}
