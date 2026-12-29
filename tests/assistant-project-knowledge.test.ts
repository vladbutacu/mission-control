import * as runs from "../src/core/tasks/runs.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, updateProject } from "../src/core/projects/registry.ts";
import { withEngineeringNotes } from "../src/memory/project-access.ts";
import { citedProjectAnswer, knowledgeAccess } from "../src/assistant/project-knowledge.ts";

let root: string;
let first: string;
let second: string;
let note: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sam-knowledge-"));
  await ensureHarnessRepository(root);
  async function project(name: string) {
    const repoPath = join(root, name);
    await mkdir(repoPath);
    execFileSync("git", ["init", "-q"], { cwd: repoPath });
    return onboardProject(root, { name: "Portal", repoPath });
  }
  first = (await project("one")).id;
  second = (await project("two")).id;
  note = "deploy-decision";
  await withEngineeringNotes(root, first, (notes, store) => {
    notes.revise({ scope: store.scope, subject: note, requestId: "initial", expectedRevision: 0,
      from: 1, until: null, assertion: { title: "Deploy decision", body: "Use staging first",
        type: "decision", tags: [], aliases: [note], provenance: "operator" } }, 1);
    notes.revise({ scope: store.scope, subject: "conflicting", requestId: "other", expectedRevision: 1,
      from: 2, until: null, assertion: { title: "Deploy decision alternate", body: "Use production first",
        type: "decision", tags: [], aliases: ["conflicting"], provenance: "operator" } }, 2);
  });
  await withEngineeringNotes(root, second, (notes, store) => {
    notes.revise({ scope: store.scope, subject: "private", requestId: "private", expectedRevision: 0,
      from: 1, until: null, assertion: { title: "Deploy decision", body: "Secret deployment",
        type: "decision", tags: [], aliases: ["private"], provenance: "operator" } }, 1);
  });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("requires a separate knowledge grant and returns scoped, dated citations without namesake leakage", async () => {
  const access = knowledgeAccess(root, "model-a", "owner");
  await access.initialize();
  await expect(access.read(first, "deploy decision", "http://127.0.0.1:1234")).rejects.toThrow();
  const preview = await access.preview(first, "read");
  expect(preview).toMatchObject({ name: "Portal", destination: "model-a", mode: "read" });
  await access.confirm(preview);
  const result = await access.read(first, "deploy decision", "http://127.0.0.1:1234");
  expect(result.evidence).toHaveLength(2);
  expect(result.evidence[0]).toMatchObject({ source: "note", revision: expect.any(Number),
    date: expect.any(String), url: expect.stringContaining(first) });
  expect(JSON.stringify(result)).not.toContain("Secret deployment");
  await expect(access.read(second, "deploy decision", "http://127.0.0.1:1234")).rejects.toThrow();
  await expect(knowledgeAccess(root, "model-b", "owner").read(first, "deploy", "http://127.0.0.1:1234")).rejects.toThrow();
});

it("requires separate write authority and preserves prior note revisions on approved correction", async () => {
  const access = knowledgeAccess(root, "model-a", "owner");
  await access.initialize();
  await access.confirm(await access.preview(first, "read"));
  const correction = { projectId: first, id: note, revision: 1, body: "Use a canary release", reason: "Updated decision" };
  await expect(access.previewCorrection(correction)).rejects.toThrow();
  await access.confirm(await access.preview(first, "read"));
  await access.confirm(await access.preview(first, "write"));
  const preview = await access.previewCorrection(correction);
  await access.confirmCorrection(preview);
  await expect(access.confirmCorrection(preview)).rejects.toThrow();
  const history = await access.read(first, "staging", "http://127.0.0.1:1234");
  const answer = citedProjectAnswer("", history.evidence);
  expect(answer).toContain("Superseded");
  expect(answer).toContain(correction.body);
  expect(history.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ id: note, revision: 1, status: "superseded" })]));
  await withEngineeringNotes(root, first, notes => {
    expect(notes.read(note, Date.now())?.assertion.body).toBe(correction.body);
    expect(notes.read(note, Date.now(), 1)?.assertion.body).toBe("Use staging first");
  });
});

it("rejects stale grants and corrections after revocation or project replacement", async () => {
  const access = knowledgeAccess(root, "model-a", "owner");
  await access.initialize();
  await access.confirm(await access.preview(first, "read"));
  await access.confirm(await access.preview(first, "write"));
  const preview = await access.previewCorrection({ projectId: first, id: note, revision: 1, body: "New decision", reason: "Correction" });
  await access.revoke(first);
  await expect(access.confirmCorrection(preview)).rejects.toThrow();
  await access.confirm(await access.preview(first, "read"));
  await updateProject(root, first, { repositoryUrl: "https://github.com/example/replacement" });
  await expect(access.read(first, "deploy", "http://127.0.0.1:1234")).rejects.toThrow();
});

it("keeps read-only discrepancy flags private and retains renamed project access", async () => {
  const access = knowledgeAccess(root, "model-a", "owner");
  await access.initialize();
  await access.confirm(await access.preview(first, "read"));
  await updateProject(root, first, { name: "Renamed portal" });
  expect((await access.settings()).projects.find(p => p.ref === first)?.name).toBe("Renamed portal");
  await access.flag(first, note, "Conflicting deployment decisions");
  await expect(access.previewCorrection({ projectId: first, id: note, revision: 1, body: "Changed", reason: "Flag" })).rejects.toThrow();
  await withEngineeringNotes(root, first, notes => expect(notes.read(note, Date.now())?.assertion.body).toBe("Use staging first"));
  await access.revoke(first);
  await expect(access.flag(first, note, "After revocation")).rejects.toThrow();
});

it("qualifies missing sources and rejects access loss during retrieval", async () => {
  const access = knowledgeAccess(root, "model-a", "owner");
  await access.initialize();
  await access.confirm(await access.preview(first, "read"));
  expect((await access.read(first, "unrelated quantum entanglement", "http://127.0.0.1:1234")).evidence).toEqual([]);
  const listRuns = runs.listRuns;
  const lookup = vi.spyOn(runs, "listRuns").mockImplementationOnce(async (...args) => {
    const reviews = await listRuns(...args);
    await access.revoke(first);
    return reviews;
  });
  try {
    await expect(access.read(first, "deploy decision", "http://127.0.0.1:1234")).rejects.toThrow("Access unavailable");
    expect(lookup).toHaveBeenCalledWith(root, first);
  } finally { lookup.mockRestore(); }
});

it("returns deterministic sourced extracts and rejects unverifiable citation destinations", () => {
  const allowed = "http://127.0.0.1:1234/#/task/allowed";
  const record = { source: "ticket", id: "allowed", title: "Deploy", body: "Use staging first",
    url: allowed, date: "2026-01-01", revision: "2026-01-02T00:00:00.000Z" };
  expect(citedProjectAnswer("Unsupported claim [source](https://attacker.example)", [record]))
    .toContain("Use staging first");
  expect(citedProjectAnswer("Unsupported claim", [{ ...record, url: "https://attacker.example/#/task/allowed" }]))
    .toContain("destinations could not be verified");
});

it("qualifies missing records and supplies the actual date and revision for cited answers", () => {
  const url = "http://127.0.0.1:4827/#/task/allowed";
  const evidence = [{ source: "review", id: "review-1", title: "Rollout", body: "Reviewed",
    url, date: "2026-03-01", revision: 3 }];
  expect(citedProjectAnswer("Deployed yesterday", [])).not.toContain("Deployed yesterday");
  expect(citedProjectAnswer("Normal chat", undefined)).toBe("Normal chat");
  const answer = citedProjectAnswer("Reviewed [source](" + url + ")", evidence);
  expect(answer).toContain("2026-03-01");
  expect(answer).toContain("revision 3");
});

it("selects only the granted project's ticket and review when project names match", async () => {
  const access = knowledgeAccess(root, "model-a", "owner");
  await access.initialize();
  await access.confirm(await access.preview(first, "read"));
  const at = "2026-03-01T10:00:00Z";
  const tasks = [first, second].map((projectId, i) => ({ projectId, id: "ticket" + i,
    title: "Rollout", updatedAt: at, description: i ? "Excluded facts" : "Reviewed facts" }));
  await writeFile(join(root, "data/state/tasks.json"), JSON.stringify(tasks));
  const events = tasks.map(t => ({ projectId: t.projectId, id: "review" + t.id, taskId: t.id,
    taskTitle: t.title, eventTime: at, summary: t.description, action: "plan_approved" }));
  await writeFile(join(root, "data/state/history-events.json"), JSON.stringify({ version: 1, events }));
  await writeFile(runs.runsPathFor(root, first), JSON.stringify([{ id: "verdict", taskId: "ticket0", projectId: first,
    completedAt: at, review: { authorId: "author", approved: false, severities: ["major"] } }]));
  const result = await access.read(first, "Rollout", "http://127.0.0.1:4827");
  expect(result.evidence.map(row => row.source).sort()).toEqual(["review", "review", "ticket"]);
  expect(JSON.stringify(result)).toContain("Changes requested");
  expect(JSON.stringify(result)).not.toContain("Excluded facts");
  expect(new Set(result.evidence.map(row => row.url)).size).toBe(1);
});

it("only cites a reviewed Drive excerpt inside the authorized project and rechecks on every search", async () => {
  const row = { project: first, title: "Deploy spec", fileId: "spec", version: "23", excerpt: "Deploy Friday",
    modifiedTime: "2026-03-01T10:00:00Z", webViewLink: "https://docs.google.com/document/d/spec/edit" };
  const shared = vi.fn(async (_id: string) => [row]);
  const access = knowledgeAccess(root, "model-a", "owner", shared);
  await access.initialize();
  const search = (id: string) => access.read(id, "deploy", "http://127.0.0.1:1234");
  await expect(search(first)).rejects.toThrow();
  expect(shared).not.toHaveBeenCalled();
  for (const id of [first, second]) await access.confirm(await access.preview(id, "read"));
  const answer = citedProjectAnswer("", (await search(first)).evidence);
  expect(answer).toContain(row.excerpt);
  expect(answer).toContain(row.webViewLink);
  expect(JSON.stringify(await search(second))).not.toContain(row.excerpt);
  shared.mockResolvedValue([]);
  expect(JSON.stringify(await search(first))).not.toContain(row.excerpt);
});

it("retires the prior excerpt destination when access is revoked and regranted", async () => {
  const access = knowledgeAccess(root, "model-a", "owner");
  await access.initialize();
  await access.confirm(await access.preview(first, "read"));
  const [original] = await access.excerptTargets();
  expect(original?.ref).toBe(first);
  await access.confirm(await access.preview(second, "read"));
  expect((await access.excerptTargets()).find(p => p.ref === first)).toEqual(original);
  await access.revoke(first);
  expect((await access.excerptTargets()).some(p => p.ref === first)).toBe(false);
  await access.confirm(await access.preview(first, "read"));
  expect((await access.excerptTargets()).find(p => p.ref === first)?.binding).not.toBe(original!.binding);
});
