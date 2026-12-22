import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, projectDir } from "../src/core/projects/registry.ts";
import { getMemoryPage } from "../src/memory/store.ts";
import { createServer } from "../src/server/app.ts";

let root: string;
let projectId: string;
const note = { slug: "release/rollout", type: "decision", title: "Rollout", tags: ["delivery"],
  content: "  Preserve the launch note.\n\nCafé ∙ 茶\n" };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mc-eng-"));
  await ensureHarnessRepository(root);
  execFileSync("git", ["init", "-q", "orchard"], { cwd: root });
  projectId = (await onboardProject(root, { repoPath: join(root, "orchard") })).id;
  vi.stubEnv("HARNESS_SAM_SIMULATION", "0");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

it("saves a project note through the API and reopens it without Sam or a page file", async () => {
  const app = createServer({ root });
  const result = await request(app).post("/api/memory/pages").send({ ...note, projectId }).expect(201);
  expect(result.body).toMatchObject({ ...note, projectId, id: expect.any(String), revision: 1 });
  expect(existsSync(join(projectDir(root, projectId), "memory/pages", note.slug + ".md"))).toBe(false);
  const reopened = await getMemoryPage(root, projectId, note.slug);
  expect(reopened).toEqual(result.body);
  const lookup = await request(createServer({ root })).get("/api/memory/pages/" + encodeURIComponent(note.slug))
    .query({ projectId, id: reopened.id, revision: reopened.revision }).expect(200);
  expect(lookup.body).toEqual(result.body);
});

it("rejects stale changes and erases an exact revision across all project readers", async () => {
  const app = createServer({ root });
  const url = "/api/memory/pages/" + encodeURIComponent(note.slug);
  const post = (body: object) => request(app).post("/api/memory/pages").send({ ...note, projectId, ...body });
  const { body: first } = await post({}).expect(201);
  const prior = { projectId, id: first.id, revision: first.revision };
  const update = { id: first.id, expectedRevision: first.revision, content: "Fleet renewal" };
  const { body: latest } = await post(update).expect(201);
  expect(latest).toMatchObject({ content: "Fleet renewal", id: first.id, revision: first.revision + 1 });
  const duplicate = await post({}).expect(409);
  expect(duplicate.body.error).toContain("short name");
  await post(update).expect(409);
  await request(app).get(url).query(prior).expect(409);
  await request(app).delete(url).query({ projectId }).expect(400);
  await request(app).delete(url).query(prior).expect(409);
  const active = { ...prior, revision: latest.revision };
  await request(app).get(url).query(active).expect(200);
  await request(app).delete(url).query(active).expect(204);
  await request(app).get(url).query(active).expect(404);
  expect((await request(app).get("/api/memory/pages").query({ projectId }).expect(200)).body).toEqual([]);
  const { body: fresh } = await post({ content: "New decision" }).expect(201);
  expect(fresh.id).not.toBe(first.id);
  await request(app).delete(url).query(active).expect(409);
  expect((await getMemoryPage(root, projectId, note.slug)).content).toBe("New decision");
});

it("retains two simultaneous completion summaries without overwriting authored context", async () => {
  const { captureTaskCompletion } = await import("../src/memory/auto-capture.ts");
  const { createTask } = await import("../src/core/tasks/tasks.ts");
  const { captureMemoryPage } = await import("../src/memory/store.ts");
  await captureMemoryPage(root, projectId, { ...note, slug: "overview" });
  // Assign the project only to completions so task creation cannot start a background context write.
  const task = await createTask(root, { title: "Keep both results", description: "Synthetic delivery", source: "manual" });
  await Promise.all(["Orchid", "Peony"].map((item, index) => captureTaskCompletion(root, { ...task,
    projectId, id: task.id + index, title: item }, item + " was recorded. " + "The verified result remains visible to the project reviewer. ".repeat(2))));
  const page = await getMemoryPage(root, projectId, "overview");
  expect(page.content).toContain(note.content);
  expect(page.content).toContain("Orchid was recorded.");
  expect(page.content).toContain("Peony was recorded.");
  expect(page.revision).toBe(3);
  expect(page.title).toBe(note.title);
});

it("starts a fresh note store after the same repository is enrolled again", async () => {
  const { removeProject } = await import("../src/core/projects/registry.ts");
  const { captureMemoryPage, listMemoryPages } = await import("../src/memory/store.ts");
  const { currentProjectStore } = await import("../src/memory/project-access.ts");
  const first = await captureMemoryPage(root, projectId, note);
  const old = await currentProjectStore(root, projectId);
  await removeProject(root, projectId);
  expect(await currentProjectStore(root, projectId)).toBeUndefined();
  const previous = projectId;
  projectId = (await onboardProject(root, { repoPath: join(root, "orchard") })).id;
  expect(projectId).not.toBe(previous);
  expect(await listMemoryPages(root, projectId)).toEqual([]);
  const renewed = await captureMemoryPage(root, projectId, { ...note, content: "Current scope only" });
  expect(renewed.id).not.toEqual(first.id);
  expect((await currentProjectStore(root, projectId))?.scope.store).not.toBe(old!.scope.store);
});

it.each(["before", "after"])("recovers a deletion interrupted %s the note commit on the next read", async point => {
  const { getProject } = await import("../src/core/projects/registry.ts");
  const { captureMemoryPage, listMemoryPages } = await import("../src/memory/store.ts");
  const { currentProjectStore } = await import("../src/memory/project-access.ts");
  const { projectFiles, saveIdentity } = await import("../src/memory/project-identity.ts");
  const { withProjectNotes } = await import("../src/memory/project-store.ts");
  const page = await captureMemoryPage(root, projectId, note);
  const old = (await currentProjectStore(root, projectId))!;
  const files = projectFiles(root, projectId);
  const pending = { ...old, deletionGeneration: old.deletionGeneration + 1 };
  await saveIdentity(files.pending, (await getProject(root, projectId))!, pending);
  if (point === "after") await withProjectNotes(old, notes => notes.erase(page.id, page.revision, Date.now()));
  expect(await currentProjectStore(root, projectId)).toBeUndefined();
  expect((await listMemoryPages(root, projectId)).map(row => row.id)).toEqual(point === "after" ? [] : [page.id]);
  expect(existsSync(files.pending)).toBe(false);
  expect(await currentProjectStore(root, projectId)).toEqual(point === "after" ? pending : old);
  if (point === "after") await expect(withProjectNotes(old, notes => notes.list(Date.now()))).rejects.toThrow();
});

it("leaves an older installation intact and refuses a second writer or an unverified fallback", async () => {
  const { mkdir, readFile, rename, writeFile } = await import("node:fs/promises");
  const { projectFiles } = await import("../src/memory/project-identity.ts");
  const { captureMemoryPage, listMemoryPages } = await import("../src/memory/store.ts");
  const files = projectFiles(root, projectId);
  await mkdir(files.source, { recursive: true });
  const old = join(files.source, "plan.md");
  const legacy = "---\ntitle: Plan\n---\nPrior delivery date\n";
  await writeFile(old, legacy);
  await expect(captureMemoryPage(root, projectId, note)).rejects.toThrow("verified import");
  expect(await readFile(old, "utf8")).toEqual(legacy);
  expect(existsSync(files.database)).toBe(false);
  await rename(files.source, files.source + ".inactive");
  const active = await captureMemoryPage(root, projectId, note);
  await rename(files.source + ".inactive", files.source);
  expect((await listMemoryPages(root, projectId)).map(row => row.id)).toEqual([active.id]);
  await rename(files.identity, files.identity + ".inactive");
  await expect(listMemoryPages(root, projectId)).rejects.toThrow("enrollment missing");
  await expect(captureMemoryPage(root, projectId, note)).rejects.toThrow("enrollment missing");
  expect(await readFile(old, "utf8")).toEqual(legacy);
  await rename(files.identity + ".inactive", files.identity);
  expect(await getMemoryPage(root, projectId, note.slug)).toEqual(active);
});
