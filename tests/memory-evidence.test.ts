import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, projectDir } from "../src/core/projects/registry.ts";
import { buildMemoryIndex, searchMemoryIndex } from "../src/memory/index.ts";
import { withEngineeringNotes } from "../src/memory/project-access.ts";
import { readProjectEvidence } from "../src/memory/project-evidence.ts";
import { executeProjectOperation } from "../src/memory/project-operations.ts";

let root: string;
let projectId: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "project-evidence-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  await ensureHarnessRepository(root);
  const repoPath = join(root, "alpha");
  execFileSync("git", ["init", "-q", repoPath]);
  projectId = (await onboardProject(root, { repoPath, name: "alpha" })).id;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("refreshes tasks, proposals, matching runs and artifacts on search and drops deleted sources", async () => {
  const tasks = join(root, "data/state/tasks.json");
  const runs = join(projectDir(root, projectId), "runs.json");
  const id = randomUUID();
  await writeFile(tasks, JSON.stringify([
    { projectId, id: "1", title: "Current", messages: [{ body: "evidencetoken" }] },
    { projectId, id: "2", title: "Change", description: "## Proposal\nevidencetoken" },
    { projectId: "other", id: "3", title: "foreigncanary" }
  ]));
  await writeFile(runs, JSON.stringify([
    { projectId, id, taskTitle: "evidencetoken", artifacts: ["prompt.md", "summary.md", "alias.md", "prompt.md/."] },
    { projectId: "other", id: randomUUID(), taskTitle: "foreigncanary" }
  ]));
  const dir = join(root, "data/runs", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "summary.md"), "evidencetoken");
  await writeFile(join(dir, "prompt.md"), "recalledcanary");
  await symlink("prompt.md", join(dir, "alias.md"));
  const first = await buildMemoryIndex(root, projectId);
  expect((await buildMemoryIndex(root, projectId)).documents).toEqual(first.documents);
  const hits = await searchMemoryIndex(root, projectId, "evidencetoken");
  expect(hits.map(hit => hit.sourceType).sort()).toEqual(["proposal", "run", "run-artifact", "task"]);
  expect(hits.every(hit => hit.projectId === projectId && hit.score > 0 && hit.snippet.includes("evidencetoken"))).toBe(true);
  expect(await searchMemoryIndex(root, projectId, "foreigncanary recalledcanary")).toEqual([]);
  await writeFile(tasks, "[]");
  await writeFile(runs, "[]");
  expect(await searchMemoryIndex(root, projectId, "evidencetoken")).toEqual([]);
  expect(await withEngineeringNotes(root, projectId, readProjectEvidence)).toEqual([]);
});

it("reads MCP capture and correction from the current revision without persisting authored bodies in evidence", async () => {
  const input = { slug: "Decisions/Exact", title: "Choice", rationale: "" };
  const capture = (args: Record<string, unknown>) => withEngineeringNotes(root, projectId, (notes, store) =>
    executeProjectOperation(notes, store.scope, randomUUID(), "project_memory_capture", { ...input, ...args }, Date.now())
  );
  await capture({ content: "previouscanary" });
  const [hit] = await searchMemoryIndex(root, projectId, "previouscanary");
  expect(hit).toMatchObject({ projectId, slug: input.slug, revision: 1 });
  await capture({ id: hit!.id, expectedRevision: 1, content: "correctedcanary" });
  expect(await searchMemoryIndex(root, projectId, "previouscanary")).toEqual([]);
  expect(await searchMemoryIndex(root, projectId, "correctedcanary")).toMatchObject([
    { id: hit!.id, revision: 2, slug: input.slug, snippet: "correctedcanary" }
  ]);
  expect(await withEngineeringNotes(root, projectId, readProjectEvidence)).toEqual([]);
});

it("shares simultaneous searches while reading fresh evidence on a subsequent request", async () => {
  const store = await import("../src/memory/project-store.ts");
  const tasks = join(root, "data/state/tasks.json");
  await writeFile(tasks, JSON.stringify(Array.from({ length: 100 }, (_, i) =>
    ({ projectId, id: String(i), title: "searchtoken", description: "x".repeat(500) }))));
  await buildMemoryIndex(root, projectId);
  const transaction = vi.spyOn(store, "withProjectNotes");
  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => searchMemoryIndex(root, projectId, "searchtoken")));
    expect(results.map(hits => hits.length)).toEqual(Array(8).fill(100));
    expect(transaction).toHaveBeenCalledTimes(1);
    await writeFile(tasks, "broken");
    await expect(searchMemoryIndex(root, projectId, "searchtoken")).rejects.toThrow("tasks.json");
    expect(transaction).toHaveBeenCalledTimes(1);
    await writeFile(tasks, "[]");
    expect(await searchMemoryIndex(root, projectId, "searchtoken")).toEqual([]);
  } finally {
    transaction.mockRestore();
  }
});
