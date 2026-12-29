import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask } from "../src/core/tasks/create.ts";
import { updateTask } from "../src/core/tasks/store.ts";
import { getTask } from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";

it("rejects a draft sent after the ticket attempt changed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ticket-panes-message-"));
  try {
    await ensureHarnessRepository(root);
    const task = await createTask(root, { title: "Test", description: "Test", source: "manual", workflowId: "bugfix" }, { skipCapture: true });
    await updateTask(root, task.id, current => ({ ...current, runId: "new" }));
    const app = createServer({ root, testMode: true });
    await request(app).post(`/api/tasks/${task.id}/messages`).send({
      author: "operator", body: "Old draft", stepId: "plan", expectedRunId: "old", noteOnly: true
    }).expect(409);
    expect((await getTask(root, task.id))?.messages).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
