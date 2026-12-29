import { captureLessonFromReply } from "../memory/auto-capture.ts";
import { finalizeCompletedTaskMemory } from "./review-completion.ts";
import { getTask, advanceTaskWorkflowStep, markTaskCompleted, patchTaskExecution, updateTask } from "../core/tasks/tasks.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import { loadWorkflow } from "../core/workflows/index.ts";
import { getCurrentStep } from "../core/workflows/run.ts";
import { runTaskTurn } from "./processor.ts";
import { now, type AdvanceAuthorTurnContext, type ProcessOptions, type TurnSummary } from "./types.ts";

export async function scheduleReviewerTurn(
  root: string,
  taskId: string,
  options: ProcessOptions | undefined
): Promise<TurnSummary> {
  const task = (await getTask(root, taskId))!;
  const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
  const step = getCurrentStep(workflow, task.workflowRun!);
  if (step.kind !== "review" && step.next) {
    await advanceTaskWorkflowStep(root, taskId);
  }
  const turn = await runTaskTurn(root, taskId, {
    ...(options ?? {}),
    ...(options?.wait !== undefined ? { wait: options.wait } : {})
  });
  const refreshed = await getTask(root, taskId);
  return (
    turn ?? {
      runId: task.runId ?? task.id,
      execution: deriveExecution(refreshed ?? task)
    }
  );
}

export async function advanceAuthorTurnWorkflow(
  root: string,
  context: AdvanceAuthorTurnContext
): Promise<TurnSummary> {
  const {
    task,
    workflow,
    run,
    replyBody,
    options,
    baseUpdates,
    runId,
    completedAt,
    statusClear = [],
    advancedTask
  } = context;

  const advanced = advancedTask ?? await advanceTaskWorkflowStep(root, task.id);
  const nextStep = getCurrentStep(workflow, advanced.workflowRun!);

  if (nextStep.kind === "create_merge_request") {
    if (options?.replayExternalSteps) {
      await updateTask(root, task.id, (current) => ({
        ...current,
        mergeRequest: { provider: "github", url: "https://replay.invalid/merge-request/1", number: 1, state: "open" },
        updatedAt: now()
      }));
      await advanceTaskWorkflowStep(root, task.id);
      const afterMergeRequest = await getTask(root, task.id);
      if (afterMergeRequest?.workflowRun && getCurrentStep(workflow, afterMergeRequest.workflowRun).kind === "resolve_conflicts") {
        await advanceTaskWorkflowStep(root, task.id);
      }
      const updated = await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates);
      return { runId, execution: deriveExecution(updated) };
    }
    await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates);
    const chained = await runTaskTurn(root, task.id, { ...options, wait: options?.wait ?? true });
    void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
    if (chained) return chained;

    const refreshed = (await getTask(root, task.id))!;
    return { runId, execution: deriveExecution(refreshed) };
  }

  if (nextStep.kind === "review") {
    const refreshed = (await getTask(root, task.id))!;
    const hasMergeRequestForReview = Boolean(refreshed.mergeRequest);
    if (!hasMergeRequestForReview) {
      void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
      const updated = await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates);
      return { runId, execution: deriveExecution(updated) };
    }
    await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates);
    void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
    return scheduleReviewerTurn(root, task.id, options);
  }

  const updated =
    nextStep.kind === "terminal"
      ? await markTaskCompleted(root, task.id, { ...baseUpdates, completedAt })
      : await patchTaskExecution(
          root,
          task.id,
          { blockedReason: null },
          baseUpdates,
          { clear: ["completedAt", ...statusClear.filter((key) => key !== "completedAt")] }
        );
  void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
  if (nextStep.kind === "terminal") {
    void finalizeCompletedTaskMemory(root, task.id, replyBody);
  }
  return { runId, execution: deriveExecution(updated) };
}
