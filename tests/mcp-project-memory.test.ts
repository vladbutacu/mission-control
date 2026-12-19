import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { withProjectNotes, type ProjectStore } from "../src/memory/project-store.ts";
import { openProjectSession } from "../src/mcp/project-session.ts";
import { callTool } from "../src/mcp/tool-registry.ts";

let root: string;
let store: ProjectStore;
const runId = "build-review";
const projectId = "orchard";
const capture = { slug: "notes/plan", title: "Plan", content: "Water the orchard", rationale: "" };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "project-memory-"));
  await ensureHarnessRepository(root);
  store = { path: join(root, "orchard.db"), key: randomBytes(32), create: true, deletionGeneration: 1,
    scope: { domain: "project", project: projectId, store: "north", generation: 1 } };
  await withProjectNotes(store, () => undefined);
});
afterEach(() => rm(root, { force: true, recursive: true }));

it("does not accept an unbound project label as a run", async () => {
  const hint = { root, runId, projectId };
  await expect(callTool(hint, "project_memory_list", {})).rejects.toThrow("Project memory unavailable");
  await expect(callTool(hint, "project_memory_capture", capture)).rejects.toThrow("Project memory unavailable");
  expect(await withProjectNotes(store, notes => notes.revision)).toBe(0);
});

it("rolls back a capture if the host withdraws the enrollment inside the transaction", async () => {
  let checks = 0;
  const session = await openProjectSession({ root, runId, store,
    current: async () => ++checks === 4 ? undefined : store });
  const ctx = { root, runId, projectId, projectSession: session.env.HARNESS_PROJECT_SESSION };
  try {
    await expect(callTool(ctx, "project_memory_capture", capture)).rejects.toThrow("Project memory unavailable");
    expect(checks).toBe(4);
    expect(await withProjectNotes(store, notes => notes.revision)).toBe(0);
  } finally {
    await session.close();
  }
});

it("binds the running session to the deletion generation even with an unchanged run and project", async () => {
  const session = await openProjectSession({ root, runId, store, current: async () => store });
  const ctx = { root, runId, projectId, projectSession: session.env.HARNESS_PROJECT_SESSION };
  try {
    await callTool(ctx, "project_memory_capture", capture);
    await withProjectNotes(store, notes => notes.advanceDeletionGeneration(2));
    await expect(callTool(ctx, "project_memory_read", { id: capture.slug })).rejects.toThrow("Project memory unavailable");
    await expect(callTool(ctx, "project_memory_capture", { ...capture, slug: "notes/late" })).rejects.toThrow();
    expect(await withProjectNotes({ ...store, deletionGeneration: 2 }, notes => notes.revision)).toBe(1);
  } finally {
    await session.close();
  }
});

it("reports a completed capture if the enrollment expires immediately after commit", async () => {
  let checks = 0;
  const session = await openProjectSession({ root, runId, store,
    current: async () => ++checks >= 5 ? undefined : store });
  const ctx = { root, runId, projectId, projectSession: session.env.HARNESS_PROJECT_SESSION };
  try {
    const outcome = await callTool(ctx, "project_memory_capture", capture).catch(error => error);
    expect(await withProjectNotes(store, notes => notes.revision)).toBe(1);
    expect(outcome).toMatchObject({ content: [{ text: expect.stringContaining('"captured": true') }] });
    await expect(callTool(ctx, "project_memory_list", {})).rejects.toThrow("Project memory unavailable");
  } finally {
    await session.close();
  }
});

it("lets a reviewer read project notes without authorizing capture", async () => {
  const author = await openProjectSession({ root, runId, store, current: async () => store });
  const reader = await openProjectSession({ root, runId, store, current: async () => store, readonly: true });
  const ctx = { root, runId, projectId, projectSession: reader.env.HARNESS_PROJECT_SESSION };
  try {
    await callTool({ ...ctx, projectSession: author.env.HARNESS_PROJECT_SESSION }, "project_memory_capture", capture);
    const result = await callTool(ctx, "project_memory_read", { id: capture.slug });
    expect(JSON.stringify(result)).toContain(capture.title);
    await expect(callTool(ctx, "project_memory_capture", { ...capture, slug: "notes/other" })).rejects.toThrow();
    expect(await withProjectNotes(store, notes => notes.revision)).toBe(1);
  } finally {
    await Promise.all([reader.close(), author.close()]);
  }
});
