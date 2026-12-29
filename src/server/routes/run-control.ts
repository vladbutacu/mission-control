import { updateRun, listAllRuns } from "../../core/tasks/runs.ts";
import { TaskAttemptConflict } from "../../core/tasks/errors.ts";
import { getTask, pauseTask } from "../../core/tasks/tasks.ts";
import { abortInflightTurn } from "../../runtime/sessions.ts";

export async function stopRun(root: string, runId: string): Promise<{ killed: boolean; aborted: boolean }> {
  const runs = await listAllRuns(root);
  const run = runs.find((candidate) => candidate.id === runId);
  const taskId = run?.taskId;
  const task = taskId ? await getTask(root, taskId) : undefined;
  if (!run || run.status !== "running" || !task || task.resolution || (task.runId !== undefined && task.runId !== runId)) throw new TaskAttemptConflict();
  if (!task.runId && runs.some(other => other.taskId === task.id && other.id !== runId &&
      (other.status === "running" || other.startedAt >= run.startedAt))) throw new TaskAttemptConflict();
  const expected = task.runId ?? null;

  const completedAt = new Date().toISOString();
  await updateRun(root, runId, { status: "paused", completedAt, blockedReason: "Stopped by user" }, "running");
  let aborted: boolean;
  try {
    await pauseTask(root, task.id, { completedAt, blockedReason: "Stopped by user", runId }, expected);
  } finally {
    // Registration can race either write. Once the run is paused, stop that exact runner even on task write failure.
    aborted = abortInflightTurn(task.id, runId);
  }
  if (!aborted && expected === null) aborted = abortInflightTurn(task.id, null);
  return { killed: true, aborted };
}
