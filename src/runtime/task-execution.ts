import { setTimeout as delay } from "node:timers/promises";
import { abortInflightTurn, listInflightTaskIds } from "./sessions.ts";

const executions = new Map<string, number>();
const deleting = new Set<string>();

function key(root: string, taskId: string): string {
  return `${root}\0${taskId}`;
}

export function isDeletingTask(root: string, taskId: string): boolean {
  return deleting.has(key(root, taskId));
}

export function trackTaskExecution(root: string, taskId: string): () => void {
  const id = key(root, taskId);
  executions.set(id, (executions.get(id) ?? 0) + 1);
  return () => {
    const remaining = executions.get(id)! - 1;
    if (remaining === 0) executions.delete(id);
    else executions.set(id, remaining);
  };
}

export async function withTaskExecution<T>(
  root: string, taskId: string, run: () => Promise<T>
): Promise<T | null> {
  if (isDeletingTask(root, taskId)) return null;
  const finish = trackTaskExecution(root, taskId);
  try {
    return await run();
  } finally {
    finish();
  }
}

export async function withStoppedTask<T>(
  root: string, taskId: string, remove: () => Promise<T>
): Promise<T> {
  const id = key(root, taskId);
  if (deleting.has(id)) throw new Error("Ticket deletion is already in progress.");
  deleting.add(id);
  try {
    const deadline = Date.now() + 10_000;
    while (executions.has(id) || listInflightTaskIds().includes(taskId)) {
      abortInflightTurn(taskId, undefined, true);
      if (Date.now() >= deadline) throw new Error("The run has not stopped yet. Retry deletion after it stops.");
      await delay(50);
    }
    return await remove();
  } finally {
    deleting.delete(id);
  }
}
