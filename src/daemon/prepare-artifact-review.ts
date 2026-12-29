import { buildReviewerPrompt, gatherReviewContext } from "../core/review/code-review.ts";
import { gatherReviewSupportingEvidence } from "../core/review/supporting-evidence.ts";
import { listAllRuns } from "../core/tasks/runs.ts";
import { markTaskBlocked } from "../core/tasks/tasks.ts";
import type { HarnessTask } from "../core/types.ts";
import { findArtifactProducingStepId, type WorkflowDefinition, type WorkflowStep } from "../core/workflows/index.ts";
import { reviewBeforePushForWorkflow } from "../core/workflows/local-review.ts";
import { usesStructuredExecution } from "../core/workflows/review-policy.ts";
import { inspectPostTurnGit, type PreparedWorkspace } from "../core/worktrees/worktrees.ts";
import { assertPublishedRevision } from "./author-attempt.ts";
import { assertLocalReviewTarget } from "./local-review.ts";
import type { RunTurnInternal, TurnSummary } from "./types.ts";

export async function prepareArtifactReview(
  root: string, refreshed: HarnessTask, workflow: WorkflowDefinition, step: WorkflowStep,
  workspace: PreparedWorkspace, memorySection: string
): Promise<{ prompt: string; reviewer: NonNullable<RunTurnInternal["reviewer"]>; snapshot: { baseRevision: string; candidateRevision: string; diff: string; diffTruncated: boolean } } | TurnSummary> {
  const structured = usesStructuredExecution(refreshed.workflowRun);
  const expected = structured && workspace.isRepo ? refreshed.validatedAuthorRevision : undefined;
  const reviewLocally = reviewBeforePushForWorkflow(workflow)?.reviewStepId === step.id && workspace.isRepo;
  let localBase;
  if (reviewLocally || (structured && workspace.isRepo && refreshed.mergeRequest)) {
    try {
      if (!expected) throw new Error("No validated author revision is available for review.");
      if (reviewLocally) {
        if (!expected.checks) throw new Error("Local review requires a checked revision.");
        localBase = await assertLocalReviewTarget(workspace, expected);
      } else await assertPublishedRevision(workspace, expected);
    } catch (error) {
      const blocked = await markTaskBlocked(root, refreshed.id, (error as Error).message);
      return { runId: blocked.runId ?? blocked.id, execution: "blocked" };
    }
  }

  const authorStepId = findArtifactProducingStepId(workflow, step.id) ?? step.id;
  const authorAgent = (await listAllRuns(root))
    .filter(run => run.taskId === refreshed.id && run.stepId === authorStepId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.agent ?? refreshed.agent;
  const gitState = await inspectPostTurnGit(workspace);
  const authorReply = (refreshed.messages ?? []).filter((m) => m.author === "agent").at(-1)?.body ?? "";
  const previousReview = refreshed.reviewRemediation?.reviewStepId === step.id
    ? refreshed.reviewRemediation.reviewedRevision : undefined;
  const reviewContext = await gatherReviewContext({
    task: refreshed,
    workspace,
    gitState,
    checkEvidence: step.reviewCheckEvidence,
    ...(expected ? { reviewedRevision: expected.revision } : {}),
    ...(localBase ? { localBase } : {}),
    ...(previousReview ? { previousReviewRevision: previousReview } : {}),
    authorReply
  });
  const prompt = buildReviewerPrompt({
    task: refreshed,
    authorAgent,
    context: reviewContext,
    memorySection,
    step,
    supportingEvidence: gatherReviewSupportingEvidence({
      task: refreshed,
      step,
      workflow,
      harnessRoot: root,
      excludeAuthorReply: authorReply
    })
  });
  const reviewer = { round: (refreshed.reviewRounds ?? 0) + 1, ...(expected ? { revision: expected.revision } : {}),
    ...(localBase ? { baseRevision: localBase.revision } : {}) };
  return {
    prompt,
    reviewer,
    snapshot: {
      baseRevision: localBase?.revision ?? reviewContext.workspace.baseRevision ?? "",
      candidateRevision: expected?.revision ?? reviewContext.workspace.headSha ?? "",
      diff: reviewContext.diff,
      diffTruncated: reviewContext.diffTruncated
    }
  };
}
