import { execSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, projectDir } from "../src/core/projects/registry.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { createTask } from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";
import { buildMemoryIndex, searchMemoryIndex, summarizeMemoryIndex } from "../src/memory/index.ts";
import * as autoCapture from "../src/memory/auto-capture.ts";
import { captureMemoryPage } from "../src/memory/store.ts";

async function onboard(root: string, name: string): Promise<string> {
  execSync(`git init ${name}`, { cwd: root });
  const project = await onboardProject(root, { repoPath: path.join(root, name), name });
  return project.id;
}

describe("embedded memory index", () => {
  let root: string;
  let homeRoot: string;
  let projectId: string;

  beforeEach(async () => {
    vi.spyOn(autoCapture, "captureProjectContextFromTask").mockResolvedValue(null);
    root = await mkdtemp(path.join(tmpdir(), "harness-memory-index-"));
    homeRoot = await mkdtemp(path.join(tmpdir(), "harness-home-"));
    execSync("git init", { cwd: root });
    await ensureHarnessRepository(root);
    projectId = await onboard(root, "alpha");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(homeRoot, { recursive: true, force: true });
  });

  it("finds fresh project notes before a rebuild without exposing paths", async () => {
    await captureMemoryPage(root, projectId, {
      slug: "decisions/current", title: "Current", type: "decision", tags: [], content: "freshcovenant"
    });
    const oldIndex = path.join(projectDir(root, projectId), "memory-index", "documents.json");
    await mkdir(path.dirname(oldIndex), { recursive: true });
    await writeFile(oldIndex, "retired index");
    const hits = await searchMemoryIndex(root, projectId, "freshcovenant");
    expect(await readFile(oldIndex, "utf8")).toBe("retired index");
    expect(hits).toMatchObject([{ sourceType: "memory", projectId, slug: "decisions/current", revision: 1 }]);
    expect(hits[0]).not.toHaveProperty("path");
  });

  it("rebuilds a project-scoped index from memory and work artifacts and rejects arbitrary files", async () => {
    await captureMemoryPage(root, projectId, {
      slug: "decisions/memory-index",
      type: "decision",
      title: "Memory Index",
      tags: ["search"],
      content: "Use a generated local index for latent recall covenant before adding embeddings."
    });
    await createTask(root, {
      title: "Add semantic recall",
      description: "Index harness artifacts for future agents.",
      agent: "codex",
      source: "manual",
      links: [],
      projectId
    });
    const run = await createRun(root, {
      taskId: "task-1",
      taskTitle: "Fake run",
      projectId,
      agent: "codex",
      status: "completed",
      startedAt: "2026-05-27T00:00:00.000Z",
      completedAt: "2026-05-27T00:01:00.000Z",
      artifacts: ["summary.md"]
    });
    await mkdir(path.join(root, "data", "runs", run.id), { recursive: true });
    await writeFile(path.join(root, "data", "runs", run.id, "summary.md"), "Run artifact mentions vector search.", "utf8");
    const targetFile = path.join(homeRoot, "notes", "agent-search.md");
    await mkdir(path.dirname(targetFile), { recursive: true });
    await writeFile(targetFile, "Target file discusses embeddings and memory retrieval.", "utf8");

    await expect(buildMemoryIndex(root, projectId, { targetPaths: [targetFile] })).rejects.toThrow();
    const index = await buildMemoryIndex(root, projectId);

    expect(index.documents.map((document) => document.sourceType)).toEqual(
      expect.arrayContaining(["memory", "task", "run", "run-artifact"])
    );
    await expect(
      readFile(path.join(projectDir(root, projectId), "memory-index", "documents.json"), "utf8")
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await searchMemoryIndex(root, projectId, "retrieval")).toEqual([]);
    expect(JSON.stringify(index)).not.toContain("latent recall covenant");
    expect((await searchMemoryIndex(root, projectId, "latent recall covenant")).at(0)).toMatchObject({
      sourceType: "memory",
      title: "Memory Index"
    });
  });

  it("skips missing run artifacts while indexing existing run data", async () => {
    const run = await createRun(root, {
      taskId: "task-1",
      taskTitle: "Interrupted run",
      projectId,
      agent: "codex",
      status: "running",
      startedAt: "2026-05-27T00:00:00.000Z",
      artifacts: ["summary.md", "log.txt"]
    });
    await mkdir(path.join(root, "data", "runs", run.id), { recursive: true });
    await writeFile(path.join(root, "data", "runs", run.id, "log.txt"), "Partial log is still useful.", "utf8");

    const index = await buildMemoryIndex(root, projectId);

    expect(index.documents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: `run:${run.id}`, sourceType: "run" }),
        expect.objectContaining({ id: `run-artifact:${run.id}:log.txt`, sourceType: "run-artifact" })
      ])
    );
    expect(index.documents.some((document) => document.id === `run-artifact:${run.id}:summary.md`)).toBe(false);
  });

  it("searches the generated index and exposes rebuild/search through the API", async () => {
    const targetFile = path.join(homeRoot, "repo", "README.md");
    await mkdir(path.dirname(targetFile), { recursive: true });
    await writeFile(targetFile, "This repository uses a durable local memory index.", "utf8");
    const app = createServer({ root, homeRoot });

    await request(app)
      .post("/api/memory/index/rebuild")
      .send({ projectId, targetPaths: [targetFile] })
      .expect(400);
    await captureMemoryPage(root, projectId, {
      slug: "notes/index", title: "Index", type: "note", content: "enrolledcovenant"
    });
    const rebuild = await request(app).post("/api/memory/index/rebuild").send({ projectId }).expect(200);
    expect(rebuild.body.documents).toMatchObject([{ sourceType: "memory", projectId, slug: "notes/index" }]);
    expect(await searchMemoryIndex(root, projectId, "durable local")).toEqual([]);
    const search = await request(app)
      .get("/api/memory/index/search")
      .query({ projectId, q: "enrolledcovenant" })
      .expect(200);
    expect(search.body).toMatchObject([{ sourceType: "memory", projectId, slug: "notes/index", revision: 1 }]);
    expect(search.body[0]).not.toHaveProperty("path");
    expect(search.body[0]).not.toHaveProperty("content");
  });

  it("removes a deleted memory page from the index so it no longer matches searches", async () => {
    const app = createServer({ root });
    await captureMemoryPage(root, projectId, {
      slug: "decisions/stale-search",
      type: "decision",
      title: "Stale Search",
      tags: ["recall"],
      content: "Unique recall token qyzxjkw for the deleted page."
    });
    await buildMemoryIndex(root, projectId);

    const beforeDelete = await searchMemoryIndex(root, projectId, "qyzxjkw");
    expect(beforeDelete.some((document) => document.sourceType === "memory")).toBe(true);

    const hit = beforeDelete[0]!;
    if (hit.sourceType !== "memory") throw Error("Missing note");
    await request(app).delete("/api/memory/pages/decisions/stale-search")
      .query({ projectId, id: hit.id, revision: hit.revision }).expect(204);

    const afterDelete = await searchMemoryIndex(root, projectId, "qyzxjkw");
    expect(afterDelete.filter((document) => document.sourceType === "memory")).toEqual([]);
  });

  it("summarizes indexed document counts by source type", async () => {
    await captureMemoryPage(root, projectId, {
      slug: "notes/example",
      type: "note",
      title: "Example",
      tags: [],
      content: "Example memory page."
    });
    await createTask(root, {
      title: "Indexed task",
      description: "Task body.",
      agent: "codex",
      source: "manual",
      links: [],
      projectId
    });

    const index = await buildMemoryIndex(root, projectId);

    expect(summarizeMemoryIndex(index)).toBe("1 project note, 1 task (2 searchable documents)");
  });
});
