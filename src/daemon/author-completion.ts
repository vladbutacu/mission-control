import { advanceAuthorTurnWorkflow, scheduleReviewerTurn } from "./schedule-review.ts";
import type { HarnessRun, HarnessTask } from "../core/types.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import { markTaskBlocked, markTaskPaused, patchTaskExecution, updateTask } from "../core/tasks/tasks.ts";
import { getStep, stepModifiesRepo, type WorkflowDefinition } from "../core/workflows/index.ts";
import { usesStructuredExecution } from "../core/workflows/review-policy.ts";
import { inspectPostTurnGit } from "../core/worktrees/worktrees.ts";
import { captureLessonFromReply } from "../memory/auto-capture.ts";
import type { AgentActivity, AgentRunner, AgentTurnResult } from "../runners/types.ts";
import { describeAuthorGitHandoffFailure, rerunAuthorForGitHandoffFailure } from "./author-handoff.ts";
import { looksLikeFinalAnswer } from "./final-answer.ts";
import { runInlineChecksRemediationLoop } from "./remediation.ts";
import { completeStructuredAuthor } from "./structured-author.ts";
import type { StructuredTurnOutcome } from "./structured-outcome.ts";
import { now, type RunTurnInternal, type TurnSummary } from "./types.ts";

interface AuthorCompletion {
  root: string;
  internal: RunTurnInternal;
  workflow: WorkflowDefinition;
  run: HarnessRun;
  task: HarnessTask;
  runDir: string;
  resolvedRunner: AgentRunner;
  result: AgentTurnResult;
  replyBody: string;
  isAborted: boolean;
  turnSucceeded: boolean;
  interactiveDone: boolean;
  baseUpdates: Partial<HarnessTask>;
  baseClear: Array<keyof HarnessTask>;
  completedAt: string;
  onOutput: (chunk: string) => void;
  onActivity: (activity: AgentActivity) => void;
  onSessionId: (sessionId: string) => void;
  outcome: StructuredTurnOutcome;
}

function turnResult(runId: string, task: HarnessTask): TurnSummary {
  return { runId, execution: deriveExecution(task) };
}

export async function completeAuthorTurn(context: AuthorCompletion): Promise<TurnSummary> {
  const {
    root, internal, workflow, run, runDir, resolvedRunner, result, replyBody, isAborted, turnSucceeded,
    interactiveDone, baseUpdates, baseClear, completedAt, onOutput, onActivity, onSessionId
  } = context;
  const { step, workspace, options } = internal;
  let { task } = context;
  if (isAborted) {
    const paused = await markTaskPaused(root, task.id, {
      ...baseUpdates,
      blockedReason: result.blockedReason ?? "Stopped by operator"
    });
    return turnResult(run.id, paused);
  }

  if (usesStructuredExecution(task.workflowRun)) return completeStructuredAuthor(context);

  if (!turnSucceeded) {
    const blocked = await markTaskBlocked(root, task.id, result.blockedReason ?? "Turn failed", {
      ...baseUpdates,
      completedAt
    });
    return turnResult(run.id, blocked);
  }

  const successClear: Array<keyof HarnessTask> = [...baseClear, "blockedReason"];

  task = await updateTask(root, task.id, (current) => ({
    ...current,
    ...baseUpdates,
    updatedAt: now()
  }));

  const gitState = await inspectPostTurnGit(workspace);
  const repoAuthorStep = workspace.isRepo && stepModifiesRepo(step) && !internal.reviewer && !internal.conversation;
  // Interactive Done (operator or auto handoff) is an explicit completion signal:
  // always evaluate the git contract. Headless still uses final-answer heuristics.
  const authorHandoffFailure =
    repoAuthorStep && (interactiveDone || looksLikeFinalAnswer(replyBody))
      ? describeAuthorGitHandoffFailure(workspace.branch, gitState)
      : null;
  if (authorHandoffFailure) {
    void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
    return rerunAuthorForGitHandoffFailure(
      root,
      task,
      authorHandoffFailure,
      options,
      step.id,
      baseUpdates,
      completedAt
    );
  }

  let pushedAt: string | undefined;
  let commitCount: number | undefined;
  let scheduleReview = false;

  // Push-flow heuristics only apply on isolated harness worktrees (branch set).
  // Plan/conversation steps may run in the destination project for context without
  // a harness branch; do not treat the main checkout as a completed author push.
  if (
    gitState &&
    workspace.branch &&
    gitState.commitCount > 0 &&
    !gitState.hasUnpushedCommits &&
    !gitState.hasUncommittedChanges
  ) {
    pushedAt = completedAt;
    commitCount = gitState.commitCount;
    const nextAfterPush = step.next ? getStep(workflow, step.next) : null;
    scheduleReview = nextAfterPush?.kind === "review";
  } else if (looksLikeFinalAnswer(replyBody)) {
    // no push, but agent declared done
  } else {
    if (gitState && gitState.commitCount > 0 && gitState.hasUnpushedCommits) {
      commitCount = gitState.commitCount;
    }
    const nextCommitCount = commitCount ?? task.commitCount;
    const updated = await patchTaskExecution(
      root,
      task.id,
      { blockedReason: null },
      {
        ...baseUpdates,
        ...(nextCommitCount !== undefined ? { commitCount: nextCommitCount } : {})
      },
      { clear: successClear }
    );
    void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
    return turnResult(run.id, updated);
  }

  await updateTask(root, task.id, (current) => {
    const { currentActivity: _activity, ...cleared } = current;
    const nextPushedAt = pushedAt ?? current.pushedAt;
    const nextCommitCount = commitCount ?? current.commitCount;
    return {
      ...cleared,
      ...baseUpdates,
      ...(nextPushedAt !== undefined ? { pushedAt: nextPushedAt } : {}),
      ...(nextCommitCount !== undefined ? { commitCount: nextCommitCount } : {})
    };
  });

  // Run the inline check loop only on the implementation/authoring step.
  // Conversation, reviewer, and git-handoff turns never reach this path (they
  // return earlier above); among agent_turn steps, non-authoring turns (analysis,
  // research, content) do not own the work the checks validate, so a failing
  // project check must not hold them. stepModifiesRepo identifies the authoring
  // step for both repo workspaces (repo-modifying step) and non-repo ones
  // (pr-driven-execution). The loop then decides internally how the outcome gates
  // each workspace type: a repo workspace on a repo-modifying step gets the full
  // remediation gate; a non-repo workspace runs the detected checks once and
  // blocks on failure (posting the outcome first), so a project with detected
  // commands can never complete past a failure.
  if (stepModifiesRepo(step)) {
    const checksLoop = await runInlineChecksRemediationLoop({
      root,
      task,
      workspace,
      workflow,
      step,
      internal,
      resolvedRunner,
      run,
      runDir,
      baseUpdates,
      baseClear,
      completedAt,
      onOutput,
      onActivity,
      onSessionId
    });
    if (!checksLoop.ok) {
      return checksLoop.summary;
    }
    task = checksLoop.task;
    if (task.turnCount !== undefined) {
      baseUpdates.turnCount = task.turnCount;
    }
    const checksPassed = checksLoop.checks.skipped || checksLoop.checks.pass;
    if ((task.checkRound || task.remediationStreak) && checksPassed) {
      await updateTask(root, task.id, (current) => {
        const {
          lastCheckFailure: _failure,
          remediationStreak: _streak,
          lastRemediationFingerprint: _fp,
          ...rest
        } = current;
        return { ...rest, checkRound: 0, updatedAt: now() };
      });
    }
  }

  if (scheduleReview) {
    await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates, { clear: baseClear });
    return scheduleReviewerTurn(root, task.id, options);
  }

  const shouldAdvanceWorkflow =
    (interactiveDone || pushedAt || looksLikeFinalAnswer(replyBody)) && !scheduleReview;
  if (shouldAdvanceWorkflow) {
    return advanceAuthorTurnWorkflow(root, {
      task,
      workflow,
      run,
      replyBody,
      workspace,
      ...(options !== undefined ? { options } : {}),
      baseUpdates,
      statusClear: successClear,
      runId: run.id,
      completedAt
    });
  }

  const updated = await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates, {
    clear: baseClear
  });
  void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
  return turnResult(run.id, updated);
}
