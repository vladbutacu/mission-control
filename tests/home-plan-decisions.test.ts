import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import request from "supertest";
import { rmRoot } from "./helpers/rm-root.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, updateTask } from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "home-plan-")); await ensureHarnessRepository(root); });
afterEach(async () => { await rmRoot(root); });

it("allows only one decision when two tabs submit the same version", async () => {
  const task = await createTask(root, { title: "Plan", description: "Scope", source: "manual", workflowId: "bugfix" });
  await updateTask(root, task.id, current => {
    const run = current.workflowRun!;
    const policy = run.reviewPolicy!;
    return { ...current, workflowRun: { ...run, currentStepId: policy.gateStepId,
      completedSteps: [...run.completedSteps, policy.planningStepId],
      planArtifacts: [{ version: 1, content: "Fix login", runId: "plan", stepId: policy.planningStepId,
        createdAt: new Date().toISOString(), references: [] }],
      planDecision: { version: 1, policyRevision: policy.revision, reason: policy.reason,
        openDecision: policy.openDecision, status: "pending", createdAt: new Date().toISOString() }
    } };
  });
  const app = createServer({ root, packageRoot: process.cwd(), testMode: true });
  const [approval, changes] = await Promise.all([
    request(app).post(`/api/tasks/${task.id}/approve-plan`).send({ version: 1 }),
    request(app).post(`/api/tasks/${task.id}/request-plan-changes`).send({ version: 1, feedback: "Add tests" })
  ]);
  expect([approval.status, changes.status].sort()).toEqual([200, 409]);
  const history = (await request(app).get(`/api/tasks/${task.id}/history`).expect(200)).body.entries;
  expect(history.filter((entry: { action: string }) =>
    ["plan_approved", "plan_changes_requested"].includes(entry.action))).toHaveLength(1);
});
