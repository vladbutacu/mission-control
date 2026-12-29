import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";
import { createTask } from "../src/core/tasks/create.ts";
import { getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";

it.each(["run", "step"] as const)("rejects approval when the %s changed after review", async changed => {
  const root = await mkdtemp(path.join(tmpdir(), "task-approval-binding-"));
  try {
    await ensureHarnessRepository(root);
    const task = await createTask(root, { title: "Approval", description: "Test", source: "manual", workflowId: "bugfix" }, { skipCapture: true });
    const expectedStepId = task.workflowRun!.currentStepId;
    const expectedRunId = task.runId ?? null;
    const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
    const nextStepId = Object.keys(workflow.steps).find(id => id !== expectedStepId)!;
    await updateTask(root, task.id, current => ({
      ...current,
      ...(changed === "run" ? { runId: "replacement-run" } : {}),
      workflowRun: { ...current.workflowRun!, ...(changed === "step" ? { currentStepId: nextStepId } : {}) }
    }));
    const response = await request(createServer({ root, testMode: true }))
      .post("/api/tasks/" + task.id + "/approve")
      .send({ expectedRunId, expectedStepId })
      .expect(409);
    expect(response.body.code).toBe("STALE_ATTEMPT");
    const after = await getTask(root, task.id);
    expect(after?.workflowRun?.stepApprovals?.[expectedStepId]).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
