import { assertTrustedVerification } from "../core/review/trusted-verification.ts";
import { markMergeRequestReadyForRepo } from "../core/merge-request/index.ts";
import { hasVerifiedReviewForRevision } from "../core/merge-request/reviews.ts";
import { refreshTaskForgeReview } from "../core/tasks/forge-review.ts";
import { addTaskMessage, getTask, updateTask } from "../core/tasks/tasks.ts";
import type { HarnessTask } from "../core/types.ts";
import { usesStructuredExecution } from "../core/workflows/review-policy.ts";
import { now } from "./types.ts";

const inflight = new Map<string, Promise<void>>();

export async function markMergeRequestReadyAtHandoff(
  root: string,
  task: HarnessTask,
  repoPath: string | undefined,
  stepId: string
): Promise<void> {
  if (!task.mergeRequest || !repoPath) return;
  const key = root + "\0" + task.id;
  const existing = inflight.get(key);
  if (existing) return existing;
  const pending = finishHandoff(root, task.id, repoPath, stepId).finally(() => inflight.delete(key));
  inflight.set(key, pending);
  return pending;
}

async function finishHandoff(root: string, taskId: string, repoPath: string, stepId: string): Promise<void> {
  const task = await getTask(root, taskId);
  const mergeRequest = task?.mergeRequest;
  if (!task || !mergeRequest || task.workflowRun?.currentStepId !== stepId ||
      task.resolution || task.pausedAt || task.interruptedAt || task.blockedReason) return;
  const runId = task.pendingForgeHandoffRunId;
  const structured = usesStructuredExecution(task.workflowRun);
  if (structured && (!runId || task.automatedReviewRevision?.runId !== runId)) return;

  const expectedHeadRevision = structured ? task.validatedAuthorRevision?.revision : undefined;
  try {
    if (structured && !hasVerifiedReviewForRevision(task, expectedHeadRevision ?? null)) {
      throw new Error("Handoff requires passing checks and an approved review of the same revision.");
    }
    await assertTrustedVerification(root, task.projectId, task.workspacePath ?? repoPath,
      task.validatedAuthorRevision?.revision ?? "", task.validatedAuthorRevision?.verificationEvidence);
    await markMergeRequestReadyForRepo({
      root, task, repoPath, provider: mergeRequest.provider, number: mergeRequest.number,
      ...(expectedHeadRevision ? { expectedHeadRevision, expectedUrl: mergeRequest.url } : {})
    });
    const refreshed = await refreshTaskForgeReview(root, { ...task, repoPath }, { force: true });
    if (refreshed.status === "not_ready") {
      throw new Error("The forge did not confirm an open, non-draft review-ready state for the current revision.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateTask(root, task.id, (current) => {
      if (current.mergeRequest?.provider !== mergeRequest.provider || current.mergeRequest.number !== mergeRequest.number ||
          current.pendingForgeHandoffRunId !== runId) return current;
      const checkedAt = now();
      return {
        ...current,
        forgeReview: {
          ...current.forgeReview,
          provider: mergeRequest.provider,
          number: mergeRequest.number,
          url: mergeRequest.url,
          status: "unknown",
          headRevision: current.forgeReview?.headRevision ?? null,
          draft: current.forgeReview?.draft ?? null,
          checkedAt,
          lastError: message
        },
        updatedAt: checkedAt
      };
    });
    await addTaskMessage(root, task.id, {
      author: "system",
      body: `Could not verify the merge request as ready for review at handoff.\n\n${message}`,
      stepId
    });
  }
  await finishPendingHandoff(root, task, runId);
}

async function finishPendingHandoff(root: string, task: HarnessTask, runId: string | undefined): Promise<void> {
  if (!runId) return;
  await updateTask(root, task.id, (current) => {
    if (current.pendingForgeHandoffRunId !== runId) return current;
    const { pendingForgeHandoffRunId: _pending, ...rest } = current;
    return { ...rest, updatedAt: now() };
  });
}
