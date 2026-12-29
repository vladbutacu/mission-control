import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createMemory, memoryAt, reviseMemory, type MemoryEvent } from "../src/assistant/memory-revisions.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, projectDir } from "../src/core/projects/registry.ts";
import { createServer } from "../src/server/app.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";

it("keeps the coding task, run and project page intact across simulation changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "assistant-proof-"));
  try {
    await ensureHarnessRepository(root);
    execFileSync("git", ["init", "-q", "alpha"], { cwd: root });
    const project = await onboardProject(root, { repoPath: join(root, "alpha"), name: "alpha" });
    function client(flag?: string) {
      vi.stubEnv("HARNESS_SAM_SIMULATION", flag);
      return request(createServer({ root, testMode: true, runner: new DeterministicAgentRunner("codex") }));
    }
    const api = client();
    const task = await api.post("/api/tasks").send({ title: "Test parser", description: "Test an empty input.",
      agent: "codex", source: "manual", links: [] }).expect(201);
    await api.post("/api/tasks/" + task.body.id + "/approve").send({
      expectedRunId: task.body.runId ?? null, expectedStepId: task.body.workflowRun?.currentStepId ?? null
    }).expect(200);
    const run = await api.post("/api/daemon/process-one").expect(200);
    expect(run.body.runId).toBeTruthy();
    await api.post("/api/memory/pages").send({ projectId: project.id, slug: "parser", type: "project",
      title: "Parser", tags: [], content: "Empty input is valid." }).expect(201);
    async function inspect(flag?: string) {
      const session = client(flag);
      await session.get("/api/assistant").expect(flag === "1" ? 200 : 404);
      const state = await session.get("/api/state").expect(200);
      expect(state.headers["x-sam-simulation"]).toBe(flag === "1" ? "1" : undefined);
      expect(state.body.tasks[0]).toMatchObject({ id: task.body.id, turnCount: 1 });
      expect(state.body.runs[0].artifacts).toContain("summary.md");
      const pages = await session.get("/api/memory/pages?projectId=" + project.id).expect(200);
      expect(pages.body[0].slug).toBe("parser");
      const { id, revision } = pages.body[0];
      const page = await session.get("/api/memory/pages/parser")
        .query({ projectId: project.id, id, revision }).expect(200);
      expect(page.body).toMatchObject({ title: "Parser", content: "Empty input is valid.", id, revision, projectId: project.id });
      const folder = projectDir(root, project.id);
      const stored = await readFile(join(folder, "notes.db"));
      expect(stored.length).toBeGreaterThan(0);
      expect(stored.includes(page.body.content)).toBe(false);
      await expect(readFile(join(folder, "memory/pages/parser.md"))).rejects.toMatchObject({ code: "ENOENT" });
      return { tasks: state.body.tasks, runs: state.body.runs, pages: pages.body, page: page.body, stored };
    }
    const before = await inspect();
    expect(await inspect("1")).toStrictEqual(before);
    expect(await inspect("0")).toStrictEqual(before);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects incompatible snapshots and old generations after synthetic erasure", () => {
  const scope = { owner: "owner", account: "account", generation: 1 };
  const event: MemoryEvent = { requestId: "first", subject: "meeting", scope, expectedRevision: 0,
    from: 0, until: null, assertion: { kind: "tentative", speaker: "user", text: "Perhaps Tuesday" } };
  const snapshot = JSON.parse(JSON.stringify(reviseMemory(createMemory(scope), scope, event, 1)));
  expect(memoryAt(snapshot, scope, 1, 1)).toHaveLength(1);
  const current = { ...scope, generation: 2 };
  const empty = createMemory(current);
  expect(memoryAt(empty, current, 2, 2)).toEqual([]);
  expect(() => reviseMemory(empty, current, event, 2)).toThrow("Invalid memory revision");
  for (const [state, grant] of [[{ ...snapshot, schema: 0 }, scope], [snapshot, current]] as const) {
    const next = { ...event, scope: grant, requestId: "second", expectedRevision: 1 };
    expect(() => memoryAt(state, grant, 2, 2)).toThrow("Invalid memory revision");
    expect(() => reviseMemory(state, grant, next, 2)).toThrow("Invalid memory revision");
  }
});
