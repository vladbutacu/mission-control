import { reopenPlanReview } from "../tasks/plan-decisions.ts";
import { listAllRuns, updateRun } from "../tasks/runs.ts";
import { listTasks, markTaskPaused, updateTask } from "../tasks/tasks.ts";
import type { HarnessRun, HarnessTask } from "../types.ts";
import { loadWorkflow } from "../workflows/index.ts";
import { isWorkflowPlanningStep, usesStructuredExecution } from "../workflows/review-policy.ts";
import { finishSteeringAttempt, queueSteeringFollowup, sealSteeringAttempt } from "../../runtime/steering.ts";
import { inspectAuthorAttempt } from "../../daemon/author-attempt.ts";

const WAITING_FOR_OLD_PROVIDER = "The previous provider process is still running. Waiting for it to stop.";

export function isProviderStillRunning(run: HarnessRun): boolean {
  if (!run.providerPid || run.status === "completed" || run.status === "paused" || run.status === "blocked") return false;
  try {
    process.kill(run.providerProcessGroup ? -run.providerPid : run.providerPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function recoverStructuredAttempt(
  root: string, task: HarnessTask, runs: HarnessRun[]
): Promise<boolean> {
  const attempt = task.activeSteeringAttempt;
  if (!usesStructuredExecution(task.workflowRun) || !attempt ||
      (attempt.phase !== "open" && attempt.phase !== "settling")) return false;
  const previous = runs.find((run) => run.id === attempt.runId);
  const alive = previous && isProviderStillRunning(previous);
  const completedAt = new Date().toISOString();
  if (previous?.status === "running") {
    await updateRun(root, previous.id, {
      status: "interrupted", completedAt, blockedReason: "The harness stopped before this attempt was recorded."
    });
  }
  if (alive) {
    await updateTask(root, task.id, (current) => {
      if (current.activeSteeringAttempt?.runId !== attempt.runId) return current;
      const { currentActivity: _activity, ...rest } = current;
      return {
        ...rest, interruptedAt: completedAt, blockedReason: WAITING_FOR_OLD_PROVIDER, updatedAt: completedAt,
        activeSteeringAttempt: { ...current.activeSteeringAttempt, phase: "settling" }
      };
    });
    return true;
  }
  if (task.blockedReason === WAITING_FOR_OLD_PROVIDER) {
    await updateTask(root, task.id, (current) => {
      if (current.blockedReason !== WAITING_FOR_OLD_PROVIDER || current.activeSteeringAttempt?.runId !== attempt.runId) return current;
      const { interruptedAt: _interrupted, blockedReason: _blocked, ...rest } = current;
      return rest;
    });
  }
  if (task.resolution || !task.workflowRun || task.workflowRun.currentStepId !== attempt.stepId) {
    await finishSteeringAttempt(root, task.id, attempt.runId);
    return true;
  }
  await sealSteeringAttempt(root, task.id, attempt.runId);
  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  const step = workflow.steps[attempt.stepId];
  const readOnly = step && (step.kind === "review" || isWorkflowPlanningStep(step, task.workflowRun));
  let authorReconciled = false;
  if (previous?.authorBaseline && task.workspacePath && task.branch && task.repoPath &&
      (previous.providerPid || previous.status === "completed")) {
    const effect = await inspectAuthorAttempt({
      cwd: task.workspacePath, branch: task.branch, repoPath: task.repoPath, isRepo: true, created: false
    }).catch(() => undefined);
    if (effect && effect.branch === previous.authorBaseline.branch &&
        (effect.remoteRevision === previous.authorBaseline.remoteRevision || effect.remoteRevision === effect.revision)) {
      await updateRun(root, previous.id, { observedAuthorEffect: effect });
      authorReconciled = true;
    }
  }
  if (readOnly || authorReconciled) {
    if (attempt.scopeChange) {
      const reopened = await reopenPlanReview(root, task.id, attempt.scopeChange, attempt.runId);
      if (reopened.workflowRun?.currentStepId !== attempt.stepId) {
        await finishSteeringAttempt(root, task.id, attempt.runId);
        return true;
      }
    } else if (attempt.pauseRequestedAt) {
      await markTaskPaused(root, task.id, { completedAt, blockedReason: "Stopped by operator", runId: attempt.runId });
      await finishSteeringAttempt(root, task.id, attempt.runId);
      return true;
    } else if (await queueSteeringFollowup(
      root, task.id, attempt.runId, "The previous provider stopped before the result could be validated."
    )) {
      return true;
    }
  }
  await updateTask(root, task.id, (current) => {
    const { currentActivity: _activity, ...rest } = current;
    return {
      ...rest,
      interruptedAt: completedAt,
      blockedReason: "The previous attempt's effects could not be reconciled automatically.",
      updatedAt: completedAt
    };
  });
  await finishSteeringAttempt(root, task.id, attempt.runId);
  return true;
}

export async function recoverStoppedStructuredAttempts(root: string): Promise<void> {
  const waiting = (await listTasks(root)).filter((task) => task.blockedReason === WAITING_FOR_OLD_PROVIDER);
  if (!waiting.length) return;
  const runs = await listAllRuns(root);
  for (const task of waiting) {
    const previous = runs.find((run) => run.id === task.activeSteeringAttempt?.runId);
    if (previous && !isProviderStillRunning(previous)) {
      await recoverStructuredAttempt(root, task, [previous]);
    }
  }
}
