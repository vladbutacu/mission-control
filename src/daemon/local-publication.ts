import { assertTrustedVerification } from "../core/review/trusted-verification.ts";
import { assertSafeGit, assertSafePush, taskIsolation } from "../core/agents/isolation/boundary.ts";
import { assertContractDelivery } from "./execution-contract.ts";
import { getTask, updateTask } from "../core/tasks/tasks.ts";
import type { HarnessTask } from "../core/types.ts";
import { defaultBaseBranch, type PreparedWorkspace } from "../core/worktrees/worktrees.ts";
import type { ReviewBeforePush } from "../core/workflows/local-review.ts";
import { jumpToWorkflowStep } from "../core/workflows/run.ts";
import { assertPublishedRevision, inspectGit, remoteRevision } from "./author-attempt.ts";
import { assertLocalCandidate } from "./local-review.ts";

/** Recheck the approved commit before the first push. A successful push can be replayed as a no-op. */
export async function publishReviewedRevision(
  root: string, task: HarnessTask, workspace: PreparedWorkspace, flow: ReviewBeforePush
): Promise<{ targetBranch: string } | null> {
  const candidate = task.validatedAuthorRevision;
  const review = task.automatedReviewRevision;
  const local = candidate?.localReview;
  const base = local?.base;
  const { cwd, repoPath } = workspace;
  const isolation = await taskIsolation(root, task.projectId, task.id);
  if (isolation) await assertSafeGit(cwd);
  if (!candidate?.checks || !local || !base || !repoPath ||
      review?.decision !== "approved" || review.revision !== candidate.revision || review.baseRevision !== base.revision) {
    throw new Error("Publication requires an approved local review of the checked revision and base.");
  }
  await assertContractDelivery(task, cwd);
  await assertTrustedVerification(root, task.projectId, cwd, candidate.revision, candidate.verificationEvidence);
  const current = await assertLocalCandidate(workspace, candidate);
  const authorized = (latest: HarnessTask | undefined): latest is HarnessTask =>
    Boolean(latest?.workflowRun?.currentStepId === flow.publishStepId &&
      latest.workflowRun.workflowId === task.workflowRun?.workflowId &&
      !latest.resolution && !latest.pausedAt && !latest.interruptedAt && !latest.blockedReason &&
      latest.validatedAuthorRevision?.revision === candidate.revision &&
      latest.validatedAuthorRevision.localReview?.base?.revision === base.revision &&
      latest.automatedReviewRevision?.runId === review.runId &&
      latest.automatedReviewRevision.decision === "approved");

  if (current.remoteRevision !== candidate.revision && current.remoteRevision !== local.remoteRevision) {
    throw new Error("The remote task branch changed after local review.");
  }
  const baseIsCurrent = async (remoteTip: string | null): Promise<boolean> => {
    const baseBranch = await defaultBaseBranch(repoPath);
    if (baseBranch === base.branch && await remoteRevision(cwd, baseBranch) === base.revision) return true;
    await updateTask(root, task.id, (latest) => {
      if (!authorized(latest)) return latest;
      const { automatedReviewRevision: _approval, ...rest } = latest;
      const run = jumpToWorkflowStep(latest.workflowRun!, flow.resolveStepId);
      return {
        ...rest,
        validatedAuthorRevision: { ...candidate, localReview: { ...local, remoteRevision: remoteTip } },
        ...(remoteTip === candidate.revision ? { pushedAt: latest.pushedAt ?? new Date().toISOString() } : {}),
        workflowRun: {
          ...run,
          completedSteps: run.completedSteps.filter(id => id !== flow.resolveStepId && id !== flow.reviewStepId)
        },
        updatedAt: new Date().toISOString()
      };
    });
    return false;
  };
  if (current.remoteRevision !== candidate.revision) {
    const latest = await getTask(root, task.id);
    if (!authorized(latest)) return null;
    await assertContractDelivery(latest, cwd);
    await assertTrustedVerification(root, latest.projectId, cwd, candidate.revision, latest.validatedAuthorRevision?.verificationEvidence);
    if ((await assertLocalCandidate(workspace, candidate)).remoteRevision !== local.remoteRevision) {
      throw new Error("The remote task branch changed after local review.");
    }
    if (!await baseIsCurrent(current.remoteRevision)) return null;
    try {
      if (isolation) await assertSafePush(cwd);
      await inspectGit(cwd, ["push", "origin", candidate.revision + ":refs/heads/" + candidate.branch], 60_000, Boolean(isolation));
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr?.trim().slice(-800);
      throw new Error("Could not push the approved revision." + (stderr ? " " + stderr : ""));
    }
  }
  await assertPublishedRevision(workspace, candidate);
  await assertLocalCandidate(workspace, candidate);
  if (!await baseIsCurrent(candidate.revision)) return null;
  const published = await updateTask(root, task.id, (latest) =>
    authorized(latest) ? { ...latest, pushedAt: latest.pushedAt ?? new Date().toISOString() } : latest
  );
  return authorized(published) ? { targetBranch: base.branch } : null;
}
