import { decideReviewRework, REVIEW_REWORK_PAUSED } from "../core/review/rework.ts";
import { formatReviewRemediation, parseReviewerVerdict } from "../core/review/code-review.ts";
import {
  addTaskMessage, advanceTaskWorkflowStep, getTask, markTaskBlocked, markTaskCompleted,
  markTaskRunning, markTaskPaused, patchTaskExecution, routeTaskToImplementationStep, updateTask
} from "../core/tasks/tasks.ts";
import { updateRun } from "../core/tasks/runs.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import { findRepoRemediationStepId, getStep, type WorkflowDefinition } from "../core/workflows/index.ts";
import { advanceWorkflowStep } from "../core/workflows/run.ts";
import type { HarnessRun, HarnessTask } from "../core/types.ts";
import { captureTaskCompletion } from "../memory/auto-capture.ts";
import { reviewHistory, reviewProgress } from "./review-progress.ts";
import { saveSteeringReceipts } from "./steering-completion.ts";
import { scheduleAuthorRerun } from "./agent-turn.ts";
import { markMergeRequestReadyAtHandoff } from "./forge-handoff.ts";
import { assertPublishedRevision } from "./author-attempt.ts";
import { assertLocalReviewTarget } from "./local-review.ts";
import type { RunTurnInternal, TurnSummary } from "./types.ts";
import type { StructuredTurnOutcome } from "./structured-outcome.ts";

function turnResult(runId: string, task: HarnessTask): TurnSummary {
  return { runId, execution: deriveExecution(task) };
}

export async function finalizeCompletedTaskMemory(root: string, taskId: string, replyBody: string): Promise<void> {
  try {
    const task = await getTask(root, taskId);
    if (!task || task.resolution !== "completed") return;
    await captureTaskCompletion(root, task, replyBody);
  } catch {
    /* memory capture must never block workflow advancement */
  }
}

interface ReviewCompletion {
  root: string;
  task: HarnessTask;
  internal: RunTurnInternal;
  workflow: WorkflowDefinition;
  run: HarnessRun;
  replyBody: string;
  structured: boolean;
  isAborted: boolean;
  turnSucceeded: boolean;
  outcome: StructuredTurnOutcome;
  receipts: Map<string, string>;
  baseUpdates: Partial<HarnessTask>;
  baseClear: Array<keyof HarnessTask>;
  completedAt: string;
}

export async function completeReviewTurn({
  root, task: current, internal, workflow, run, replyBody, structured, isAborted,
  turnSucceeded, outcome, receipts, baseUpdates, baseClear, completedAt
}: ReviewCompletion): Promise<TurnSummary> {
  const task = current;
  const { step, workspace, options } = internal;
  if (structured && isAborted) {
    const paused = await markTaskPaused(root, task.id, { ...baseUpdates, blockedReason: "Stopped by operator" });
    return turnResult(run.id, paused);
  }
  const verdict = parseReviewerVerdict(replyBody);
  const revision = internal.reviewer?.revision;
  const baseRevision = internal.reviewer?.baseRevision;
  if (revision) {
    try {
      const proof = current.validatedAuthorRevision;
      if (proof?.revision !== revision) throw new Error("The review revision is no longer current.");
      if (baseRevision) {
        const base = await assertLocalReviewTarget(workspace, proof);
        if (base.revision !== baseRevision) throw new Error("The review base is no longer current.");
      } else {
        await assertPublishedRevision(workspace, proof);
      }
    } catch (error) {
      const blocked = await markTaskBlocked(root, task.id, (error as Error).message, { ...baseUpdates, completedAt });
      return turnResult(run.id, blocked);
    }
  }
  if (structured && outcome.validForSteering) await saveSteeringReceipts(root, current, run, receipts);
  if (revision && current.validatedAuthorRevision?.revision === revision && turnSucceeded &&
      !isAborted && !verdict.parseFailed && verdict.decision !== "none") {
    await updateRun(root, run.id, { review: {
      authorId: current.validatedAuthorRevision.runId,
      approved: verdict.decision === "approved",
      severities: verdict.comments.map(comment => comment.severity?.toLowerCase() || "unknown")
    } });
  }
  const requestsRework = verdict.decision === "changes_requested" && !isAborted && turnSucceeded;
  const implementationStepId = requestsRework ? findRepoRemediationStepId(workflow) : null;
  const remediationPrompt = implementationStepId ? formatReviewRemediation(verdict, structured ? "" : undefined) : undefined;
  const previous = current.reviewRemediation;
  const reworks = previous?.reviewStepId === step.id ? previous.automaticReworks ?? 0 : 0;
  const history = remediationPrompt && previous?.reviewStepId === step.id
    ? await reviewHistory(workspace.cwd, previous) : [];
  const progress = remediationPrompt ? await reviewProgress(workspace.cwd, revision, verdict) : undefined;
  const decision = progress ? decideReviewRework(history, progress) : "continue";
  const pauseRework = decision !== "continue";
  const approvedRun = revision && turnSucceeded && verdict.decision === "approved" && current.workflowRun
    ? advanceWorkflowStep(workflow, current.workflowRun, "approved").run : undefined;
  const reachesHandoff = approvedRun && getStep(workflow, approvedRun.currentStepId).kind === "terminal";
  const reviewed = await updateTask(root, task.id, (current) => {
    const { currentActivity: _activity, ...cleared } = current;
    const updated: HarnessTask = {
      ...cleared,
      reviewState: verdict.decision,
      reviewRounds: (current.reviewRounds ?? 0) + 1,
      ...(revision && turnSucceeded && verdict.decision !== "none" ? {
        automatedReviewRevision: { runId: run.id, revision, decision: verdict.decision, ...(baseRevision ? { baseRevision } : {}) }
      } : {}),
      ...(reachesHandoff && current.mergeRequest ? {
        pendingForgeHandoffRunId: run.id
      } : {}),
      ...baseUpdates
    };
    if (implementationStepId && remediationPrompt) {
      updated.reviewRemediation = {
        authorStepId: implementationStepId, reviewStepId: step.id, findings: remediationPrompt,
        automaticReworks: pauseRework ? reworks : reworks + 1,
        ...(progress ? { progress: [...history, progress] } : {}),
        ...(decision !== "continue" ? { pauseReason: decision } : {}),
        ...(revision ? { reviewedRevision: revision } : {})
      };
      if (pauseRework) {
        updated.blockedReason = REVIEW_REWORK_PAUSED;
        updated.completedAt = completedAt;
      }
    } else if (verdict.decision === "approved" && turnSucceeded && updated.reviewRemediation?.reviewStepId === step.id) {
      delete updated.reviewRemediation;
    }
    return updated;
  });

  if (verdict.decision === "approved" && (!structured || turnSucceeded)) {
    const advanced = await advanceTaskWorkflowStep(root, task.id, "approved");
    const nextStep = getStep(workflow, advanced.workflowRun!.currentStepId);
    if (nextStep.kind === "terminal") {
      // Review accepted the work: this is the only point at which the draft
      // MR/PR becomes ready for review. No-op when there is no merge request.
      await markMergeRequestReadyAtHandoff(
        root,
        advanced,
        workspace.repoPath ?? advanced.repoPath,
        nextStep.id
      );
      const done = await markTaskCompleted(root, task.id, { ...baseUpdates, completedAt });
      void finalizeCompletedTaskMemory(root, task.id, replyBody);
      return turnResult(run.id, done);
    }
    const updated = await patchTaskExecution(
      root,
      task.id,
      { blockedReason: null },
      baseUpdates,
      { clear: baseClear }
    );
    return turnResult(run.id, updated);
  }

  if (pauseRework) return turnResult(run.id, reviewed);

  if (requestsRework) {
    if (!implementationStepId || !remediationPrompt) {
      const blocked = await markTaskBlocked(
        root,
        task.id,
        "Reviewer requested changes but workflow has no implementation step.",
        { ...baseUpdates, completedAt }
      );
      return turnResult(run.id, blocked);
    }
    await addTaskMessage(root, task.id, {
      author: "system",
      body: "Reviewer asked for changes; rerunning author.",
      stepId: step.id
    });
    await routeTaskToImplementationStep(root, task.id, "changes_requested");
    await markTaskRunning(root, task.id, baseUpdates);
    return scheduleAuthorRerun(root, task.id, structured ? "" : remediationPrompt, options, implementationStepId);
  }

  const reviewRound = (task.reviewRounds ?? 0) + 1;
  const blocked = await markTaskBlocked(
    root,
    task.id,
    verdict.coverageGaps?.length ? "Review could not finish. " + verdict.coverageGaps.join(" ").slice(0, 1000)
      : verdict.parseFailed
      ? `Reviewer verdict JSON could not be parsed after ${reviewRound} round(s).`
      : `Reviewer returned unclear verdict after ${reviewRound} round(s).`,
    { ...baseUpdates, completedAt }
  );
  return turnResult(run.id, blocked);
}
