import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, removeProject } from "../src/core/projects/registry.ts";
import { createRun, updateRun } from "../src/core/tasks/runs.ts";
import { insertTask, updateTask } from "../src/core/tasks/store.ts";
import { callTool } from "../src/mcp/tool-registry.ts";
import type { McpToolContext } from "../src/mcp/types.ts";
import { memoryTurnDriver } from "./helpers/memory-turn-driver.ts";
import { createAgentRunner } from "../src/runners/index.ts";
import { normalizeTool, normalizeModelPool } from "../src/core/agents/config/normalize.ts";
import {
  createSessionManager,
  type PtyHandle,
  type PtySpawnOptions
} from "../src/terminal/session-manager.ts";
import { setTerminalSessionManagerForTests } from "../src/terminal/manager.ts";
import {
  resetInteractiveControlForTests
} from "../src/terminal/interactive-control.ts";

const spawnCalls: PtySpawnOptions[] = [];
const exitHandlers: Array<(info: { exitCode: number; signal?: number }) => void> = [];

function fakeSpawn(opts: PtySpawnOptions): PtyHandle {
  spawnCalls.push(opts);
  return {
    pid: 42,
    cols: opts.cols,
    rows: opts.rows,
    write() {},
    resize() {},
    kill() { exitHandlers.at(-1)?.({ exitCode: 0 }); },
    onData() {},
    onExit(cb) {
      exitHandlers.push(cb);
    }
  };
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "runner-memory-"));
  await ensureHarnessRepository(root);
  setTerminalSessionManagerForTests(createSessionManager({ spawn: fakeSpawn }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resetInteractiveControlForTests();
  setTerminalSessionManagerForTests(null);
  spawnCalls.length = 0;
  exitHandlers.length = 0;
  await rm(root, { recursive: true, force: true });
});

async function enrollment() {
  execFileSync("git", ["init", "-q", "orchard"], { cwd: root });
  const cwd = join(root, "orchard");
  const { id: projectId } = await onboardProject(root, { repoPath: cwd, name: "orchard" });
  const now = new Date().toISOString();
  const task = { id: "apple", title: "Apple", description: "", agent: "shell-agent", source: "manual" as const,
    links: [], targets: [], messages: [], createdAt: now, updatedAt: now, projectId };
  await insertTask(root, task);
  const { id: runId } = await createRun(root, { projectId, taskId: task.id, taskTitle: task.title,
    startedAt: now, status: "running", agent: task.agent, artifacts: [] });
  await updateTask(root, task.id, stored => ({ ...stored, runId }));
  const pool = normalizeModelPool({ id: "shell-default", toolId: task.agent, enabled: true });
  return { task, runId, cwd, projectId, pool };
}

async function fixture() {
  const { task, runId, cwd, projectId, pool } = await enrollment();
  const tool = normalizeTool({ id: task.agent, adapter: "generic", command: "/bin/echo", enabled: true });
  return async function turn(
    exercise: (ctx: McpToolContext) => Promise<void>,
    options: { reviewer?: boolean; missing?: boolean; unrelated?: boolean } = {}
  ) {
    const runner = createAgentRunner(task.agent, { tool, pool }, {
      interactive: true, stepContext: { stepKind: options.reviewer ? "review" : "agent_turn" }
    });
    const id = options.missing ? "missing" : runId;
    const turnNumber = spawnCalls.length + 1;
    const result = runner.runTurn({
      harnessRoot: root, task: options.unrelated ? { ...task, id: "another" } : task,
      runId: id, runDir: join(root, id), cwd, prompt: "Test", turnNumber
    });
    await expect.poll(() => spawnCalls.length).toBe(turnNumber);
    const spawn = spawnCalls.at(-1)!;
    const ticket = spawn.env["HARNESS_PROJECT_SESSION"];
    const ctx = { root, runId: id, projectId, ...(ticket ? { projectSession: ticket } : {}) };
    try {
      if (ticket) expect(spawn.args.join(" ").includes(ticket)).toBe(false);
      await exercise(ctx);
    } finally {
      runner.abort();
      const outcome = await result;
      if (ticket) expect(JSON.stringify(outcome).includes(ticket)).toBe(false);
    }
    await expect(callTool(ctx, "project_memory_list", {})).rejects.toThrow("Project memory unavailable");
  };
}

const capture = { slug: "notes/plan", title: "Plan", content: "Water the orchard", rationale: "" };

it("captures and reads only during the enrolled turn", async () => {
  const turn = await fixture();
  await turn(async ctx => {
    await callTool(ctx, "project_memory_capture", capture);
    expect(JSON.stringify(await callTool(ctx, "project_memory_read", { id: capture.slug }))).toContain(capture.content);
  });
});

it("renews for a reviewer without granting writes", async () => {
  const turn = await fixture();
  let first: string | undefined;
  await turn(async ctx => {
    first = ctx.projectSession;
    await callTool(ctx, "project_memory_capture", capture);
  });
  await turn(async ctx => {
    expect(ctx.projectSession !== first).toBe(true);
    expect(JSON.stringify(await callTool(ctx, "project_memory_read", { id: capture.slug }))).toContain(capture.content);
    await expect(callTool(ctx, "project_memory_capture", { ...capture, slug: "notes/other" })).rejects.toThrow();
  }, { reviewer: true });
});

it("removes inherited access for missing and unrelated runs and keeps task tools", async () => {
  vi.stubEnv("HARNESS_PROJECT_SESSION", "a".repeat(64));
  const turn = await fixture();
  for (const options of [{ missing: true }, { unrelated: true }]) {
    await turn(async ctx => {
      expect(Boolean(ctx.projectSession)).toBe(false);
      expect(JSON.stringify(await callTool(ctx, "list_tasks", {}))).toContain("Apple");
      await expect(callTool(ctx, "project_memory_list", {})).rejects.toThrow();
    }, options);
  }
});

it.each(["run", "project", "task"])("revokes an active turn on withdrawal of its %s", async kind => {
  const turn = await fixture();
  await turn(async ctx => {
    await callTool(ctx, "project_memory_list", {});
    if (kind === "run") await updateRun(root, ctx.runId, { status: "completed" });
    else if (kind === "task") await updateTask(root, "apple", task => ({ ...task, runId: "replacement" }));
    else await removeProject(root, ctx.projectId!);
    await expect(callTool(ctx, "project_memory_capture", capture)).rejects.toThrow();
  });
});

it("runs the local stdio server with inherited credentials outside provider config and audit", async () => {
  vi.stubEnv("HARNESS_SAM_SIMULATION", "0");
  const { task, runId, cwd, pool, projectId } = await enrollment();
  const command = join(root, "driver.cjs");
  await writeFile(command, memoryTurnDriver, { mode: 0o700 });
  const tool = normalizeTool({ id: task.agent, adapter: "claude", command, enabled: true });
  const runner = createAgentRunner(task.agent, { tool, pool });
  const result = await runner.runTurn({
    task, cwd, harnessRoot: root, runId, runDir: join(root, runId), turnNumber: 1, prompt: "Test"
  });
  expect(result.exitCode).toBe(0);
  expect(result.reply).toBe("verified");

  const { createServer } = await import("../src/server/app.ts");
  const { default: request } = await import("supertest");
  const { buildMemoryRecallSection } = await import("../src/memory/recall.ts");
  const { createStateBackup } = await import("../src/core/backup/archive.ts");
  const app = createServer({ root });
  const { body: page } = await request(app).get("/api/memory/pages/notes%2Fdriver").query({ projectId }).expect(200);
  expect(page).toMatchObject({ title: "Driver", content: "Water the orchard", projectId });
  const index = await request(app).post("/api/memory/index/rebuild").send({ projectId }).expect(200);
  expect(index.body.documents).toContainEqual(expect.objectContaining({ sourceType: "memory", id: page.id, revision: page.revision }));
  const recalled = await buildMemoryRecallSection(root, task, { extraQuery: "orchard driver" });
  expect(recalled).toContain(page.id);
  expect(recalled).toContain(page.content);
  const backup = await mkdtemp(join(tmpdir(), "runner-archive-"));
  const manifest = await createStateBackup(root, join(backup, "workflow.mcbk"))
    .finally(() => rm(backup, { recursive: true, force: true }));
  const files = manifest.files.map(entry => entry.path);
  expect(files).toContain("data/state/projects/" + projectId + "/notes.db");
  expect(files.some(file => /project-access|memory-index|mcp-audit|prompt\.md|sam-|memory\/pages/.test(file))).toBe(false);
}, 30000);

it("rebuilds project evidence on a coding turn before and after a task correction", async () => {
  const turn = await fixture();
  await turn(async ctx => {
    const search = async (query: string) => JSON.stringify(await callTool(ctx, "project_evidence_search", { query }));
    await updateTask(root, "apple", task => ({ ...task, description: "originalmango" }));
    expect(await search("originalmango")).toContain("originalmango");
    await updateTask(root, "apple", task => ({ ...task, description: "correctedpear" }));
    expect(await search("originalmango")).not.toContain("originalmango");
    expect(await search("correctedpear")).toContain("correctedpear");
  });
});
