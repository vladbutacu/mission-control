import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { createProposal } from "../src/core/proposals/proposals.ts";
import { listAllRuns } from "../src/core/tasks/runs.ts";
import { createTask, getTask, listTasks, setTaskStatus } from "../src/core/tasks/tasks.ts";
import { captureMemoryPage, getMemoryPage } from "../src/memory/store.ts";
import { createServer } from "../src/server/app.ts";
import type { AgentRunner, AgentTurnResult } from "../src/runners/types.ts";

function holdTurn() {
  let resolve!: (value: AgentTurnResult) => void;
  const promise = new Promise<AgentTurnResult>((finish) => { resolve = finish; });
  return { promise, resolve };
}

describe("task deletion", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-task-deletion-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const stopped: AgentTurnResult = {
    reply: "", exitCode: 1, command: "fixture", rawLog: "", blockedReason: "Stopped by operator"
  };

  it("keeps a ticket until its active run stops, then retains the run in history", async () => {
    const turn = holdTurn();
    const runner: AgentRunner = { agent: "codex", abort: vi.fn(), runTurn: vi.fn(() => turn.promise) };
    const app = createServer({ root, runner });
    execFileSync("git", ["init", "--quiet", root]);
    const project = await onboardProject(root, { repoPath: root });
    const page = await captureMemoryPage(root, project.id, {
      slug: "overview", type: "context", title: "Overview", content: "Remember the deployment process."
    });
    const task = await createTask(root, { source: "manual", title: "Active", description: "Active run to delete", projectId: project.id });
    const response = await request(app).post(`/api/tasks/${task.id}/turn`).expect(200);
    await vi.waitFor(() => expect(runner.runTurn).toHaveBeenCalledOnce(), { timeout: 8000 });

    const deletion = request(app).delete(`/api/tasks/${task.id}`).then((result) => result);
    try {
      await vi.waitFor(() => expect(runner.abort).toHaveBeenCalledOnce(), { timeout: 8000 });
      expect(await getTask(root, task.id)).toBeDefined();
      expect((await listAllRuns(root))[0]?.status).toBe("running");
    } finally {
      turn.resolve(stopped);
      await deletion;
    }

    expect((await deletion).status).toBe(200);
    expect(await getTask(root, task.id)).toBeUndefined();
    expect(await listAllRuns(root)).toMatchObject([{ id: response.body.runId, taskId: task.id, status: "paused" }]);
    expect(await readFile(path.join(root, "data", "runs", response.body.runId, "prompt.md"), "utf8"))
      .toContain("Active run to delete");
    expect(await getMemoryPage(root, project.id, page.slug)).toEqual(page);
  });

  it("bulk deletes tickets across states and keeps a ticket whose run cannot be stopped", async () => {
    const turn = holdTurn();
    const runner: AgentRunner = {
      agent: "codex",
      abort: vi.fn(() => { throw new Error("Fixture cannot stop"); }),
      runTurn: vi.fn(() => turn.promise)
    };
    const app = createServer({ root, runner, testMode: true });
    const active = await createTask(root, { source: "manual", title: "Active", description: "Keep on stop failure" });
    const keep = await createTask(root, { source: "manual", title: "Unselected", description: "Keep unrelated ticket" });
    const proposal = await createProposal(root, {
      kind: "skill", title: "Proposed", rationale: "Fixture", targetPath: "skills/example/SKILL.md", content: "# Example"
    });
    const selected = [proposal.id];
    for (const status of ["blocked", "cancelled", "paused", "completed"] as const) {
      const task = await createTask(root, { source: "manual", title: status, description: "Delete across states" });
      await setTaskStatus(root, task.id, status);
      selected.push(task.id);
    }

    const running = request(app).post(`/api/tasks/${active.id}/turn`).then((result) => result);
    try {
      await vi.waitFor(() => expect(runner.runTurn).toHaveBeenCalledOnce(), { timeout: 8000 });
      const response = await request(app).post("/api/tasks/delete")
        .send({ ids: [...selected, active.id, selected[0]] }).expect(200);
      expect(response.body).toEqual({ deleted: selected.length, failures: [{ id: active.id, error: "Fixture cannot stop" }] });
      expect((await listTasks(root)).map((task) => task.id)).toEqual([keep.id, active.id]);
    } finally {
      turn.resolve(stopped);
      expect((await running).status).toBe(200);
    }
  });
});
