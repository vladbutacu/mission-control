export type DraftTarget = { taskId: string; stepId: string; runId: string | null };

export function draftTarget(taskId: string, stepId: string, runId?: string): DraftTarget {
  return { taskId, stepId, runId: runId ?? null };
}

export function draftMatches(previous: DraftTarget | null, current: DraftTarget): boolean {
  return Boolean(previous && previous.taskId === current.taskId && previous.stepId === current.stepId &&
    previous.runId === current.runId);
}
