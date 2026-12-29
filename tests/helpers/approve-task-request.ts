import type { Express } from "express";
import request from "supertest";
import { getTask } from "../../src/core/tasks/tasks.ts";

export async function approveTaskRequest(app: Express, root: string, taskId: string) {
  const task = await getTask(root, taskId);
  if (!task) throw new Error("Approval task is missing from state.");
  await request(app).post("/api/tasks/" + taskId + "/approve").send({
    expectedRunId: task.runId ?? null,
    expectedStepId: task.workflowRun?.currentStepId ?? null
  }).expect(200);
}
