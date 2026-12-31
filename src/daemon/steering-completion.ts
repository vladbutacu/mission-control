import { reopenPlanReview } from "../core/tasks/plan-decisions.ts";
import { updateRun } from "../core/tasks/runs.ts";
import { addTaskMessage, updateTask } from "../core/tasks/tasks.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import type { HarnessRun, HarnessTask } from "../core/types.ts";
import { acknowledgeSteeringCommands, queueSteeringFollowup, steeringCommandsForStep } from "../runtime/steering.ts";
import { inspectAuthorAttempt } from "./author-attempt.ts";
import type { RunTurnInternal, TurnSummary } from "./types.ts";

interface PausedCompletion {
  root: string;
  task: HarnessTask;
  run: HarnessRun;
  internal: RunTurnInternal;
  baseUpdates: Partial<HarnessTask>;
  completedAt: string;
}

export async function blockCurrentAttempt(
  { root, task, run, internal, baseUpdates, completedAt }: PausedCompletion,
  blockedReason: string
): Promise<TurnSummary> {
  const updated = await updateTask(root, task.id, (current) => {
    if (current.resolution || current.runId !== run.id || current.workflowRun?.currentStepId !== internal.step.id ||
        current.activeSteeringAttempt?.phase !== "settling") return current;
    const { currentActivity: _activity, ...rest } = current;
    return { ...rest, ...baseUpdates, blockedReason, completedAt };
  });
  return { runId: run.id, execution: deriveExecution(updated) };
}

export async function recordStoppedAuthorEffect(
  { root, task, run, internal }: PausedCompletion
): Promise<{ identified: boolean; message?: string }> {
  if (!run.authorBaseline) return { identified: true };
  const effect = await inspectAuthorAttempt(internal.workspace).catch(() => undefined);
  const message = effect?.remoteRevision && effect.remoteRevision !== run.authorBaseline.remoteRevision
    ? `Origin contains revision ${effect.remoteRevision} from the stopped implementation.`
    : effect ? "Origin has no new revision from the stopped implementation."
    : "The stopped implementation's remote revision could not be verified.";
  if (effect) await updateRun(root, run.id, { observedAuthorEffect: effect });
  await addTaskMessage(root, task.id, { author: "system", body: message, stepId: internal.step.id });
  return { identified: Boolean(effect), message };
}

export async function finishScopeChange(
  context: PausedCompletion,
  decision: string
): Promise<TurnSummary> {
  const { root, task, run, internal } = context;
  const effect = await recordStoppedAuthorEffect(context);
  if (!effect.identified) {
    return blockCurrentAttempt(context, effect.message ?? decision);
  }
  const reopened = await reopenPlanReview(root, task.id, decision, run.id);
  if (reopened.workflowRun?.currentStepId === internal.step.id) {
    return blockCurrentAttempt(context, decision);
  }
  return { runId: run.id, execution: "idle" };
}

export async function requireSteeringReceipts(
  { root, task, run, internal, baseUpdates, completedAt }: PausedCompletion,
  receipts: Map<string, string>,
  resultValid: boolean
): Promise<TurnSummary | undefined> {
  const commands = steeringCommandsForStep(task, internal.step.id, { includeAcknowledged: !internal.reviewer });
  const remaining = commands.filter(({ id }) => !resultValid || !receipts.has(id));
  if (!remaining.length) return undefined;
  const reason = `The result needs verified evidence for these corrections: ${remaining.map(({ id }) => id).join(", ")}.`;
  return repairStructuredAttempt({ root, task, run, internal, baseUpdates, completedAt }, reason);
}

export async function repairStructuredAttempt(
  context: PausedCompletion,
  reason: string,
  failedCheckKey?: string
): Promise<TurnSummary> {
  const { root, task, run, baseUpdates } = context;
  const queued = await queueSteeringFollowup(root, task.id, run.id, reason, baseUpdates, failedCheckKey);
  if (queued) {
    return { runId: run.id, execution: "idle" };
  }
  return blockCurrentAttempt(context, reason);
}

export async function saveSteeringReceipts(
  root: string, task: HarnessTask, run: HarnessRun, receipts: Map<string, string>
): Promise<void> {
  const commands = steeringCommandsForStep(task, run.stepId ?? "");
  const applicable = new Map(commands.flatMap(({ id }) => {
    const evidence = receipts.get(id);
    return evidence ? [[id, evidence] as const] : [];
  }));
  await acknowledgeSteeringCommands(root, task.id, run.id, applicable);
}
