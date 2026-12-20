import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { vi } from "vitest";
import { createServer } from "../../src/server/app.ts";
import { ensureHarnessRepository } from "../../src/core/bootstrap/repository.ts";
import { loadWorkflow } from "../../src/core/workflows/index.ts";
import { policyDigest } from "../../src/assistant/inbox-policy.ts";
import { simulatedStart } from "../../src/shared/assistant-simulation.ts";
import type { ManagedRule } from "../../src/shared/assistant-lifecycle.ts";
import { rmRoot } from "./rm-root.ts";

export function reference({ id, revision, snapshot }: ManagedRule) {
  return { id, revision, snapshot };
}

export async function lifecycleFixture() {
  const root = await mkdtemp(join(tmpdir(), "sam-lifecycle-api-"));
  await ensureHarnessRepository(root);
  const sessionId = randomUUID();
  const source = {
    enrollment: randomUUID(), resource: randomUUID(), generation: 1, projectId: randomUUID(),
    taskId: randomUUID(), expiresAt: Date.now() + 600_000,
  };
  const flow = await loadWorkflow(root, "code-feature");
  const grant = {
    version: 1, id: randomUUID(), owner: sessionId, project: source.enrollment, target: source.resource,
    generation: 1, projectId: source.projectId, taskId: source.taskId, policyDigest,
    workflowDigest: createHash("sha256").update(JSON.stringify(flow)).digest("hex"),
    source: "engineering.review-status", filter: "awaiting_review", action: "private.inbox",
    days: "weekdays", maxActive: 1, expiresAt: simulatedStart + 30 * 86_400_000,
  };
  const save = (name: string, value: unknown) =>
    writeFile(join(root, "data", "state", name + ".json"), JSON.stringify(value));
  await save("tasks", [{
    id: source.taskId, projectId: source.projectId, title: "Orchard review", updatedAt: "2026-01-03T00:00:00.000Z",
    reviewState: "none", turnCount: 1, messages: [],
    workflowRun: { workflowId: "code-feature", currentStepId: "review", completedSteps: [], stepApprovals: [] },
  }]);
  await save("sam-engineering", source);
  await save("sam-feedback", { sessionId, receipt: null, anchor: Date.now() });
  await save("sam-automation-grant", grant);
  for (const flag of ["SIMULATION", "FEEDBACK", "ENGINEERING", "ACTIVATION"]) vi.stubEnv("HARNESS_SAM_" + flag, "1");
  const store = { path: join(root, "runs.db"), key: randomBytes(32), create: true };
  const planner = vi.fn().mockResolvedValue({ kind: "watch", time: "09:30", days: "weekdays" });
  const automation = "/api/assistant/automation";
  function open() {
    const options = { root, testMode: true, automationPlanner: planner, automationStore: store };
    const api = request(createServer(options));
    const read = async () => (await api.get("/api/assistant").expect(200)).body;
    const post = (body: object, url = automation + "/lifecycle") => api.post(url)
      .set("Host", "localhost:4827").set("Origin", "http://localhost:4827").send({ version: 1, sessionId, ...body });
    return { read, post };
  }
  async function activate() {
    const { read, post } = open();
    const { engineering: choice } = await read();
    const { body: preview } = await post({ choice, message: "Watch this review" }, automation).expect(200);
    const { body } = await post({ choice, preview, operation: "confirm" }, automation + "/consent").expect(200);
    return body.grant;
  }
  return { root, store, sessionId, source, grant, planner, save, open, activate, automation, cleanup: () => rmRoot(root) };
}
