import type { HarnessTask } from "../core/types.ts";

export function mayDispatchTaskTurn(task: HarnessTask | undefined, runId: string): boolean {
  return Boolean(task && task.runId === runId && !task.resolution && !task.pausedAt && !task.interruptedAt);
}
