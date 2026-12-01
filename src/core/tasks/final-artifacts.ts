import type { HarnessRun, HarnessTask } from "../types.ts";
import { updateTask } from "./store.ts";

export interface ArtifactHandoff {
  version: number;
  runId: string;
  stepId: string;
  file: "summary.md";
  status: "pending" | "acknowledged";
  createdAt: string;
  acknowledgedAt?: string;
}

export class FinalArtifactConflict extends Error {}

export function artifactHandoffForRun(
  task: HarnessTask,
  run: HarnessRun,
  stepId: string,
  createdAt: string
): ArtifactHandoff | undefined {
  if (run.taskId !== task.id || run.stepId !== stepId || run.stepArtifact?.file !== "summary.md") return undefined;
  if (task.artifactHandoff?.runId === run.id) return task.artifactHandoff;
  return {
    version: (task.artifactHandoff?.version ?? 0) + 1,
    runId: run.id,
    stepId,
    file: "summary.md",
    status: "pending",
    createdAt
  };
}

export function acknowledgeFinalArtifact(
  root: string,
  taskId: string,
  version: number | undefined
): Promise<HarnessTask> {
  return updateTask(root, taskId, (task) => {
    const artifact = task.artifactHandoff;
    if (!artifact || artifact.version !== version || artifact.status !== "pending" ||
        task.resolution !== "completed" || task.mergeRequest) {
      throw new FinalArtifactConflict("The deliverable changed. Refresh the task before acknowledging it.");
    }
    const acknowledgedAt = new Date().toISOString();
    return {
      ...task,
      artifactHandoff: { ...artifact, status: "acknowledged", acknowledgedAt },
      updatedAt: acknowledgedAt
    };
  });
}
