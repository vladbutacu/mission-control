import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, updateProject } from "../src/core/projects/registry.ts";
import { readStoredTasks } from "../src/core/tasks/store.ts";
import { ticketHandoff } from "../src/assistant/personal/ticket-handoff.ts";
import type { PersonalState } from "../src/assistant/personal/store.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sam-ticket-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("requires a separate creation grant and creates one private, unapproved ticket on concurrent retries", async () => {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const project = await onboardProject(root, { name: "Portal", repoPath });
  let state: PersonalState = { feeds: [] };
  const store = {
    read: async () => structuredClone(state),
    update: async (edit: (data: PersonalState) => void) => { edit(state); return structuredClone(state); },
  };
  const service = ticketHandoff(root, store);
  const draft = { projectId: project.id, workflowId: "code-feature-v3", title: "Repair export",
    request: "Fix export", criteria: ["Export works"] };
  await expect(service.preview(draft)).rejects.toThrow();
  const grant = await service.previewGrant(project.id);
  await service.grant(grant, () => true);
  const preview = await service.preview(draft);
  expect(await readStoredTasks(root)).toHaveLength(0);
  const results = await Promise.all([service.confirm(preview.ref, { retain: true, origin: "private-chat" }, () => true),
    service.confirm(preview.ref, { retain: true, origin: "private-chat" }, () => true)]);
  expect(results[0]?.id).toBe(results[1]?.id);
  const tasks = await readStoredTasks(root);
  expect(tasks).toHaveLength(1);
  expect(JSON.stringify(tasks)).not.toContain("private-chat");
  expect(tasks[0]).toMatchObject({ title: "Repair export", projectId: project.id, source: "manual" });
  expect(tasks[0]?.approvedAt).toBeUndefined();
  expect(await service.links()).toHaveLength(1);
  await updateProject(root, project.id, { status: "paused" });
  expect(await service.confirm(preview.ref, { retain: false }, () => true)).toEqual(results[0]);
  await expect(service.preview(draft)).rejects.toThrow();
});

it("keeps omitted mail context private and recovers existing links after access changes", async () => {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const project = await onboardProject(root, { name: "Portal", repoPath });
  const mail = { subject: "Export", body: "Repair export", headers: "private-header", other: "private-message" };
  let state: PersonalState = { feeds: [] };
  const store = { read: async () => structuredClone(state),
    update: async (edit: (data: PersonalState) => void) => { edit(state); return structuredClone(state); } };
  const service = ticketHandoff(root, store);
  await service.grant(await service.previewGrant(project.id), () => true);
  const draft = { projectId: project.id, workflowId: "code-feature-v3", title: mail.subject,
    request: mail.body, criteria: ["Export works"] };
  const first = await service.preview(draft);
  const created = await service.confirm(first.ref, { retain: false, origin: "inbox:private" }, () => true);
  expect(await service.originLinks("inbox:private")).toEqual([]);
  const existing = await service.preview({ ...draft, existingId: created.id });
  const linked = await service.confirm(existing.ref, { retain: true, origin: "inbox:private" }, () => true);
  expect(linked.id).toBe(created.id);
  expect(await service.originLinks("inbox:private")).toEqual([linked]);
  expect(await service.originLinks("inbox:other")).toEqual([]);
  const tasks = await readStoredTasks(root);
  expect(tasks).toHaveLength(1);
  expect(JSON.stringify(tasks)).not.toMatch(/private-header|private-message|inbox:private/);
  const entry = state.ticketHandoff!.entries[first.ref]!;
  entry.state = "approved";
  delete entry.link;
  await service.revoke(project.id, () => true);
  const retry = () => ticketHandoff(root, store).confirm(existing.ref, { retain: true }, () => true);
  await expect(retry()).rejects.toThrow("Creation access required");
  const pending = state.ticketHandoff!.entries[existing.ref]!;
  pending.state = "approved";
  delete pending.link;
  await expect(retry()).rejects.toThrow("Creation access required");
  expect(await service.originLinks("inbox:private")).toEqual([]);
  await service.grant(await service.previewGrant(project.id), () => true);
  await updateProject(root, project.id, { status: "paused" });
  await expect(retry()).rejects.toThrow("Project unavailable");
  expect(await ticketHandoff(root, store).confirm(first.ref, { retain: false }, () => true)).toEqual(created);
  expect(await readStoredTasks(root)).toHaveLength(1);
});

it("invalidates a preview when the displayed project name changes", async () => {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const project = await onboardProject(root, { name: "Portal", repoPath });
  const state: PersonalState = { feeds: [] };
  const service = ticketHandoff(root, { read: async () => state,
    update: async edit => { edit(state); return state; } });
  await service.grant(await service.previewGrant(project.id), () => true);
  const preview = await service.preview({ projectId: project.id, workflowId: "code-feature-v3",
    title: "Repair", request: "Fix export", criteria: ["Works"] });
  await updateProject(root, project.id, { name: "Renamed" });
  await expect(service.confirm(preview.ref, { retain: false }, () => true)).rejects.toThrow();
  expect(await readStoredTasks(root)).toHaveLength(0);
});
