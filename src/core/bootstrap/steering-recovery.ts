import path from "node:path";
import { readTextFile } from "../infra/fs.ts";
import { progressKey } from "../../daemon/retry-edits.ts";
import { reopenPlanReview } from "../tasks/plan-decisions.ts";
import { listAllRuns, updateRun } from "../tasks/runs.ts";
import { listTasks, markTaskPaused, updateTask } from "../tasks/tasks.ts";
import type { HarnessRun, HarnessTask } from "../types.ts";
import { loadWorkflow } from "../workflows/index.ts";
import { isWorkflowPlanningStep, usesStructuredExecution } from "../workflows/review-policy.ts";
import { finishSteeringAttempt, progressReportKey, queueSteeringFollowup, sealSteeringAttempt } from "../../runtime/steering.ts";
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

const unreconciled = "The previous attempt's effects could not be reconciled automatically.";

/** A restart during setup can leave an interrupted run with no provider or summary. */
export async function recoverImplementationCheckpoint(root: string, task: HarnessTask, runs: HarnessRun[]) {
  const active = task.activeSteeringAttempt;
  const checkpoint = active?.progressKeys?.at(-2);
  if (!active || !checkpoint || (active.phase === "open" && (task.blockedReason || task.interruptedAt)) || active.pauseRequestedAt || active.scopeChange || task.pausedAt || task.resolution ||
      task.upstream?.closedAt || active.runId !== task.runId || active.stepId !== task.workflowRun?.currentStepId ||
      (active.phase !== "open" && !(active.phase === "finished" && task.interruptedAt && task.blockedReason === unreconciled))) return false;
  const [interrupted, prior] = runs.filter(run => run.taskId === task.id);
  if (!interrupted || interrupted.id !== active.runId || interrupted.providerPid ||
      (active.phase === "open" ? interrupted.checkpointPending !== true : interrupted.checkpointPending !== undefined) ||
      !["running", "interrupted"].includes(interrupted.status) || !prior || prior.stepId !== active.stepId ||
      prior.status !== "completed" || prior.authorResult || !prior.authorBaseline ||
      JSON.stringify(prior.authorBaseline) !== JSON.stringify(interrupted.authorBaseline)) return false;
  const report = await readTextFile(root, path.join(root, "data", "runs", prior.id, "summary.md"));
  if (!report || progressReportKey(report) !== active.progressKeys?.at(-1)) return false;
  const followup = { ...active, phase: "followup" as const, checkpoint, repairReason: report.trim().slice(0, 12000) };
  const key = await progressKey(root, { ...task, activeSteeringAttempt: followup }, "followup").catch(() => undefined);
  if (key !== checkpoint) return false;
  const resumed = await updateTask(root, task.id, current => {
    if (current.runId !== task.runId || current.resolution || current.pausedAt || current.upstream?.closedAt ||
        current.blockedReason !== task.blockedReason || current.interruptedAt !== task.interruptedAt ||
        JSON.stringify(current.workflowRun) !== JSON.stringify(task.workflowRun) ||
        JSON.stringify(current.activeSteeringAttempt) !== JSON.stringify(active)) return current;
    const { blockedReason: _reason, interruptedAt: _stop, currentActivity: _activity, ...rest } = current;
    return { ...rest, activeSteeringAttempt: followup, updatedAt: new Date().toISOString() };
  });
  return resumed.activeSteeringAttempt?.phase === "followup" && resumed.runId === task.runId;
}

export async function recoverStructuredAttempt(
  root: string, task: HarnessTask, runs: HarnessRun[]
): Promise<boolean> {
  const attempt = task.activeSteeringAttempt;
  if (!usesStructuredExecution(task.workflowRun) || !attempt) return false;
  if (attempt.phase !== "open" && attempt.phase !== "settling") return false;
  const previous = runs.find((run) => run.id === attempt.runId);
  const alive = previous && isProviderStillRunning(previous);
  const completedAt = new Date().toISOString();
  if (previous?.status === "running") {
    await updateRun(root, previous.id, {
      status: "interrupted", completedAt, blockedReason: "The harness stopped before this attempt was recorded."
    });
  }
  if (previous?.status === "running" && !task.blockedReason && !task.interruptedAt &&
      await recoverImplementationCheckpoint(root, task, runs)) return true;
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
      blockedReason: unreconciled,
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
