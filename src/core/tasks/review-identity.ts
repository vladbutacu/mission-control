import { forgeReviewIsInactive, mergeWasConfirmed } from "../merge-request/review-lifecycle.ts";

export type ReviewInboxKind = "plan" | "forge" | "artifact";

export interface HistoryEventIdentity {
  id: string;
  eventTime: string;
  actor: string;
  taskId: string;
  taskTitle: string;
  summary: string;
  projectId?: string;
  runId?: string;
}

export interface ReviewRequestIdentity extends HistoryEventIdentity {
  kind: ReviewInboxKind;
}

export interface ReviewTask {
  id: string;
  title: string;
  agent: string;
  projectId?: string;
  resolution?: string;
  upstream?: { closedAt?: string };
  workflowRun?: {
    planDecision?: { version: number; status: string; createdAt: string };
    planArtifacts?: Array<{ version: number; runId: string }>;
  };
  forgeReview?: { status: string; headRevision?: string | null; number: number; checkedAt: string };
  mergeRequest?: { state?: string; mergedAt?: string };
  validatedAuthorRevision?: { runId: string };
  artifactHandoff?: { version: number; runId: string; createdAt: string; status: string };
}

function reviewRequest(
  task: ReviewTask,
  kind: ReviewInboxKind,
  version: string | number,
  eventTime: string,
  summary: string,
  runId?: string
): ReviewRequestIdentity {
  return {
    id: `${task.id}:${kind}:${version}`,
    taskId: task.id,
    kind,
    eventTime,
    actor: kind === "forge" ? "forge" : task.agent,
    taskTitle: task.title,
    summary,
    ...(task.projectId ? { projectId: task.projectId } : {}),
    ...(runId ? { runId } : {})
  };
}

export function hasActiveReviewWork(task: ReviewTask): boolean {
  if (task.upstream?.closedAt) return false;
  return !task.resolution || (task.resolution === "completed" && !!task.mergeRequest && !mergeWasConfirmed(task.mergeRequest));
}

/** Return active review requests with IDs shared by browser alerts and the server inbox. */
export function reviewRequestsForTask(task: ReviewTask): ReviewRequestIdentity[] {
  const requests: ReviewRequestIdentity[] = [];
  const artifact = task.artifactHandoff;
  if (task.resolution === "completed" && !task.mergeRequest && artifact?.status === "pending") {
    return [reviewRequest(
      task, "artifact", artifact.version, artifact.createdAt, `Deliverable v${artifact.version} needs review`, artifact.runId
    )];
  }
  if (!hasActiveReviewWork(task)) return [];
  const decision = task.workflowRun?.planDecision;
  if (decision?.status === "pending") {
    requests.push(reviewRequest(
      task, "plan", decision.version, decision.createdAt, `Plan v${decision.version} needs review`,
      task.workflowRun?.planArtifacts?.find((artifact) => artifact.version === decision.version)?.runId
    ));
  }

  const forge = task.forgeReview;
  if (forge?.status === "ready" && forge.headRevision && !forgeReviewIsInactive(task)) {
    requests.push(reviewRequest(
      task, "forge", forge.headRevision, forge.checkedAt, `Pull request #${forge.number} is ready for review`,
      task.validatedAuthorRevision?.runId
    ));
  }

  return requests;
}
