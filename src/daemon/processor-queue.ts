import { pressureRetryIsWaiting } from "./pressure-retry.ts";
import { reviewReworkIsPaused, REVIEW_REWORK_PAUSED } from "../core/review/rework.ts";
import { retryRejectedPlan } from "./plan-review.ts";
import { checkRetry, reworkReviewId } from "./retry-edits.ts";
import { isProviderStillRunning, recoverImplementationCheckpoint } from "../core/bootstrap/steering-recovery.ts";
import { usesStructuredExecution } from "../core/workflows/review-policy.ts";
import {
  inspectPostTurnGit,
  prepareStepWorkspace
} from "../core/worktrees/worktrees.ts";
import {
  advanceTaskWorkflowStep,
  getTask,
  listTasks,
  markTaskBlocked,
  patchTaskExecution,
  routeTaskToImplementationStep
} from "../core/tasks/tasks.ts";
import { listAllRuns } from "../core/tasks/runs.ts";
import {
  isDaemonQueueCandidate,
  isTaskResumable,
  isTaskRunning,
  isTaskTerminal
} from "../core/tasks/status.ts";
import { getCurrentStep } from "../core/workflows/run.ts";
import {
  findRepoRemediationStepId,
  isPostPushWorkflowStep,
  loadWorkflow,
  stepModifiesRepo,
  taskNeedsGitOperatorFollowup
} from "../core/workflows/index.ts";
import type { HarnessTask } from "../core/types.ts";
import { listInflightTaskIds } from "../runtime/sessions.ts";
import { runTaskTurn } from "./processor.ts";
import { MAX_RESUME_ATTEMPTS, now, type ProcessOptions, type TurnSummary } from "./types.ts";

export function shouldAutoRunAuthorForOperatorFollowup(
  task: HarnessTask,
  workflow: Awaited<ReturnType<typeof loadWorkflow>>
): boolean {
  return taskNeedsGitOperatorFollowup(task, workflow);
}

async function listPersistedRunningTaskIds(root: string): Promise<Set<string>> {
  const runs = await listAllRuns(root);
  return new Set(runs.filter((run) => run.status === "running").map((run) => run.taskId));
}

export async function runOperatorFollowupTurn(
  root: string,
  taskId: string,
  options?: ProcessOptions
): Promise<TurnSummary | null> {
  const task = await getTask(root, taskId);
  if (!task?.workflowRun) return null;

  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  if (!shouldAutoRunAuthorForOperatorFollowup(task, workflow)) return null;
  if (isTaskRunning(task, listInflightTaskIds())) return null;

  const remediationStepId = findRepoRemediationStepId(workflow);
  if (!remediationStepId) return null;

  const step = getCurrentStep(workflow, task.workflowRun);
  if (isPostPushWorkflowStep(workflow, step.id)) {
    await routeTaskToImplementationStep(root, taskId);
  }

  return runTaskTurn(root, taskId, options);
}

export async function processNextApprovedTask(
  root: string,
  options?: ProcessOptions
): Promise<TurnSummary | null> {
  const [tasks, runningTaskIds] = await Promise.all([listTasks(root), listPersistedRunningTaskIds(root)]);
  const workflows = await Promise.all(
    tasks.map((t) => (t.workflowRun ? loadWorkflow(root, t.workflowRun.workflowId) : null))
  );
  const next = tasks.find((task, i) => {
    const workflow = workflows[i];
    return workflow && !runningTaskIds.has(task.id) && !pressureRetryIsWaiting(task) && isDaemonQueueCandidate(task, workflow);
  });
  if (!next) return null;
  return runTaskTurn(root, next.id, options);
}

export async function processAllApprovedTasks(
  root: string,
  options?: ProcessOptions
): Promise<TurnSummary[]> {
  const [tasks, runningTaskIds] = await Promise.all([listTasks(root), listPersistedRunningTaskIds(root)]);
  const workflows = await Promise.all(
    tasks.map((t) => (t.workflowRun ? loadWorkflow(root, t.workflowRun.workflowId) : null))
  );
  const candidates = tasks.filter((task, i) => {
    const workflow = workflows[i];
    return workflow && !runningTaskIds.has(task.id) && !pressureRetryIsWaiting(task) && isDaemonQueueCandidate(task, workflow);
  });
  const results: TurnSummary[] = [];
  for (const task of candidates) {
    const result = await runTaskTurn(root, task.id, options);
    if (result) results.push(result);
  }
  return results;
}

const resuming = new Set<string>();

export async function resumeTask(
  root: string,
  taskId: string,
  options?: ProcessOptions
): Promise<TurnSummary | null> {
  const key = root + "\0" + taskId;
  if (resuming.has(key)) return null;
  resuming.add(key);
  try {
    return await dispatchResume(root, taskId, options);
  } finally {
    resuming.delete(key);
  }
}

async function dispatchResume(
  root: string,
  taskId: string,
  options?: ProcessOptions
): Promise<TurnSummary | null> {
  const task = await getTask(root, taskId);
  if (!task) return null;
  if (!isTaskResumable(task)) return null;
  let resumeSteering: Partial<HarnessTask> = {};
  const runs = usesStructuredExecution(task.workflowRun) && task.runId ? await listAllRuns(root) : undefined;
  if (runs) {
    const last = runs.find(({ id }) => id === task.runId);
    if (last && isProviderStillRunning(last)) return null;
    const active = task.activeSteeringAttempt;
    if (last?.status === "interrupted" && active?.phase === "finished" && active.progressKeys?.length &&
        !last.providerPid && last.checkpointPending === undefined && !options?.retryToken) {
      if (!await recoverImplementationCheckpoint(root, task, runs)) return null;
      return runTaskTurn(root, task.id, options);
    }
    if (last?.status === "paused" && last.observedAuthorEffect &&
        active?.runId === last.id && active.stepId === task.workflowRun?.currentStepId && !active.scopeChange) {
      resumeSteering = { activeSteeringAttempt: {
        runId: last.id, stepId: active.stepId, phase: "followup", followups: 0,
        repairReason: "Resume the paused implementation and verify any already-published work."
      } };
    }
  }
  if (isTaskRunning(task, listInflightTaskIds())) return null;
  let workflow: Awaited<ReturnType<typeof loadWorkflow>> | undefined;
  if (task.workflowRun) {
    workflow = await loadWorkflow(root, task.workflowRun.workflowId);
    if (isTaskTerminal(task, workflow)) return null;
  }

  if (reviewReworkIsPaused(task) && task.runId) {
    const next = await routeTaskToImplementationStep(root, task.id, "changes_requested", {
      runId: task.runId, blockedReason: REVIEW_REWORK_PAUSED
    });
    if (next.blockedReason || next.workflowRun?.currentStepId !== next.reviewRemediation?.authorStepId) return null;
    return runTaskTurn(root, task.id, options);
  }

  const currentStepId = task.workflowRun?.currentStepId;
  const hasCurrentStepAgentOverride =
    currentStepId !== undefined && task.stageAgentOverrides?.[currentStepId] !== undefined;
  const unscopedLegacyAttempts =
    task.resumeAttemptsStepId == null && (task.resumeAttempts ?? 0) > 0 && !hasCurrentStepAgentOverride;
  const reviewId = reworkReviewId(task);
  const sameStep =
    currentStepId !== undefined &&
    (!reviewId || task.resumeAttemptsReviewRunId === reviewId) &&
    (task.resumeAttemptsStepId === currentStepId || unscopedLegacyAttempts);
  await checkRetry(root, task, options?.retryToken);
  const retries = options?.retryToken && (sameStep || reviewId) ? runs ?? await listAllRuns(root) : undefined;
  const review = reviewId && retries?.find(run => run.taskId === task.id && run.id === reviewId);
  const reviewedRetries = retries?.filter(run => run.taskId === task.id && run.stepId === currentStepId &&
    run.metrics?.retry && run.authorBaseline?.reviewedEdits && (!review || run.startedAt >= review.startedAt)).length;
  const attempts = reviewedRetries !== undefined ? reviewedRetries + 1 :
    currentStepId === undefined
      ? (task.resumeAttempts ?? 0) + 1
      : (sameStep ? (task.resumeAttempts ?? 0) : 0) + 1;
  if (attempts > MAX_RESUME_ATTEMPTS) {
    await markTaskBlocked(
      root,
      taskId,
      `Exceeded maximum resume attempts (${MAX_RESUME_ATTEMPTS})`
    );
    return null;
  }
  const attemptUpdates =
    currentStepId !== undefined
      ? { resumeAttempts: attempts, resumeAttemptsStepId: currentStepId, ...(reviewId ? { resumeAttemptsReviewRunId: reviewId } : {}) }
      : { resumeAttempts: attempts };

  const replanned = await retryRejectedPlan(root, task, attempts);
  if (replanned !== undefined) return replanned ? runTaskTurn(root, taskId, options) : null;

  if (workflow && task.workflowRun && !usesStructuredExecution(task.workflowRun)) {
    const step = getCurrentStep(workflow, task.workflowRun);
    if (step.kind === "agent_turn" && stepModifiesRepo(step)) {
      const workspace = await prepareStepWorkspace(task, step, { harnessRoot: root });
      const gitState = await inspectPostTurnGit(workspace);
      if (gitState && gitState.commitCount > 0 && !gitState.hasUnpushedCommits) {
        await patchTaskExecution(
          root,
          taskId,
          { pausedAt: null, interruptedAt: null, blockedReason: null, completedAt: null },
          {
            ...attemptUpdates,
            pushedAt: now(),
            commitCount: gitState.commitCount,
            checkRound: 0
          },
          { clear: ["currentActivity", "lastCheckFailure", "lastRemediationFingerprint"] }
        );
        await advanceTaskWorkflowStep(root, taskId);
        const updated = (await getTask(root, taskId))!;
        return { runId: updated.runId ?? taskId, execution: "idle" };
      }
    }
  }

  const active = task.activeSteeringAttempt;
  if (active?.phase === "finished" && active.runId === task.runId && active.stepId === currentStepId &&
      task.blockedReason && (options?.retryToken || task.blockedReason.startsWith("Mechanical checks failed ("))) {
    return runTaskTurn(root, taskId, {
      ...options, retryFrom: { runId: active.runId, stepId: active.stepId, reason: task.blockedReason, attempts }
    });
  }

  await patchTaskExecution(
    root,
    taskId,
    { pausedAt: null, interruptedAt: null, blockedReason: null, completedAt: null },
    { ...attemptUpdates, ...resumeSteering }
  );
  return runTaskTurn(root, taskId, options);
}
