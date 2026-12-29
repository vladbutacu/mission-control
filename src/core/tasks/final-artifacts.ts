import type { HarnessRun, HarnessTask } from "../types.ts";
import { getTask, updateTask } from "./store.ts";
import crypto from "node:crypto";
import { canRevertToStep, loadWorkflow, rewindWorkflowRunForRevert } from "../workflows/index.ts";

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

export async function requestFinalArtifactChanges(
  root: string,
  taskId: string,
  version: number | undefined,
  feedback: string
): Promise<HarnessTask> {
  const body = feedback.trim();
  if (!body) throw new FinalArtifactConflict("Feedback is required to request changes.");
  if (body.length > 10_000) throw new FinalArtifactConflict("Feedback must be 10,000 characters or fewer.");
  const initial = await getTask(root, taskId);
  if (!initial?.workflowRun) throw new FinalArtifactConflict("The deliverable changed. Refresh the task before requesting changes.");
  const workflowId = initial.workflowRun.workflowId;
  const workflow = await loadWorkflow(root, workflowId);
  return updateTask(root, taskId, (task) => {
    const artifact = task.artifactHandoff;
    if (!artifact || artifact.version !== version || artifact.status !== "pending" ||
        task.resolution !== "completed" || task.mergeRequest || !task.workflowRun) {
      throw new FinalArtifactConflict("The deliverable changed. Refresh the task before requesting changes.");
    }
    if (task.workflowRun.workflowId !== workflowId || !canRevertToStep(workflow, task, artifact.stepId)) {
      throw new FinalArtifactConflict("The deliverable step can no longer be reopened.");
    }
    const timestamp = new Date().toISOString();
    const history = task.artifactHistory ?? [];
    const preserved = history.some((item) => item.version === artifact.version)
      ? history
      : [...history, artifact];
    const { resolution: _resolution, completedAt: _completedAt, runId: _runId, startedAt: _startedAt,
      blockedReason: _blockedReason, currentActivity: _currentActivity, pausedAt: _pausedAt,
      interruptedAt: _interruptedAt, ...rest } = task;
    return {
      ...rest,
      workflowRun: rewindWorkflowRunForRevert(workflow, task.workflowRun, artifact.stepId),
      artifactHistory: preserved,
      messages: [...task.messages, { id: crypto.randomUUID(), author: "operator", body, createdAt: timestamp, stepId: artifact.stepId, artifactVersion: artifact.version }],
      updatedAt: timestamp
    };
  });
}
