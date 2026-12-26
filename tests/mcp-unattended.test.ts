import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { insertTask } from "../src/core/tasks/store.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { callTool, TOOL_DEFS } from "../src/mcp/tool-registry.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mc-unattended-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function seed(id: string) {
  execFileSync("git", ["init", "-q", id], { cwd: root });
  const repoPath = join(root, id);
  const { id: projectId } = await onboardProject(root, { name: id, repoPath });
  const now = new Date().toISOString();
  await insertTask(root, { id, title: id, description: "", agent: "codex", source: "manual",
    links: [], targets: [], messages: [], createdAt: now, updatedAt: now, projectId });
  const run = await createRun(root, { projectId, taskId: id, taskTitle: id, agent: "codex",
    startedAt: now, status: "running", artifacts: ["summary.md"] });
  const dir = join(root, "data/runs", run.id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "summary.md"), id);
  return { root, projectId, runId: run.id };
}

it("isolates lists, direct reads, artifact links and project writes", async () => {
  const a = await seed("orchard");
  const b = await seed("foreign");
  for (const name of ["list_tasks", "list_runs"]) {
    const text = JSON.stringify(await callTool(a, name, {}));
    expect(text).toContain("orchard");
    expect(text).not.toContain("foreign");
  }
  expect(JSON.stringify(await callTool(a, "read_run", { runId: a.runId }))).toContain("orchard");
  await expect(callTool(a, "read_run", { runId: b.runId })).rejects.toThrow(/not found/i);
  await expect(callTool(a, "read_task", { id: "foreign" })).rejects.toThrow(/not found/i);
  await symlink(join(root, "data/runs", b.runId, "summary.md"), join(root, "data/runs", a.runId, "log.txt"));
  await expect(callTool(a, "read_run", { runId: a.runId, file: "log.txt" })).rejects.toThrow();
  for (const name of ["tech_debt_capture", "define_project_job"]) {
    await expect(callTool(a, name, { projectId: b.projectId })).rejects.toThrow(/project/i);
  }
  const debt = { title: "Concern", description: "Review" };
  expect(JSON.stringify(await callTool(a, "tech_debt_capture", debt))).toContain(a.projectId);
  await expect(callTool(a, "tech_debt_capture", { ...debt, targets: [{ path: join(root, "foreign"), kind: "directory" }] })).rejects.toThrow();
});

it("advertises only known reads for unattended approval", () => {
  for (const name of ["list_tasks", "read_task", "list_runs", "read_run", "project_memory_search"]) {
    expect(TOOL_DEFS.find(tool => tool.name === name)).toMatchObject({ annotations: { readOnlyHint: true } });
  }
  for (const name of ["tech_debt_capture", "define_project_job", "project_memory_capture", "propose_rule"]) {
    expect(TOOL_DEFS.find(tool => tool.name === name)).not.toMatchObject({ annotations: { readOnlyHint: true } });
  }
});

it("issues a read-only notes session to the matching live autonomy attempt only", async () => {
  const { withTurnSession } = await import("../src/runners/project-session.ts");
  const { withCommitScope } = await import("../src/core/infra/commit.ts");
  const { updateRun } = await import("../src/core/tasks/runs.ts");
  const ctx = await seed("orchard");
  const now = new Date().toISOString();
  const task = { id: "autonomy:project:" + ctx.projectId + ":review", projectId: ctx.projectId,
    source: "autonomy" as const, agent: "codex", title: "Review", description: "", targets: [], links: [],
    messages: [], createdAt: now, updatedAt: now };
  await updateRun(root, ctx.runId, { taskId: task.id, autonomyAttempt: { id: "current", stateFileName: "review.json" } });
  for (const id of ["stale", "current"]) {
    await withCommitScope(work => work(), id, () => withTurnSession({
      mode: "plan", task, cwd: root, harnessRoot: root, runId: ctx.runId, turnNumber: 1, prompt: "Review"
    }, "codex", false, async ticket => {
      expect(Boolean(ticket)).toBe(id === "current");
      if (ticket) {
        const session = { ...ctx, projectSession: ticket };
        await callTool(session, "project_memory_list", {});
        await expect(callTool(session, "project_memory_capture", {})).rejects.toThrow();
      }
      return { reply: "", command: "", exitCode: 0, rawLog: "" };
    }));
  }
});

it("limits unattended CLI approvals to the Mission Control read tools", async () => {
  const { builtinAgentConfigBundle } = await import("../src/core/agents/config/templates.ts");
  const { writeLaunchExtensions } = await import("../src/mcp/launcher.ts");
  const { projectId, runId } = await seed("orchard");
  const runDir = join(root, "data/runs", runId);
  for (const adapter of ["codex", "claude", "opencode"]) {
    const tool = builtinAgentConfigBundle().tools.find(t => t.adapter === adapter)!;
    const config = await writeLaunchExtensions({ tool, harnessRoot: root, runId, runDir, projectId,
      cwd: root, extensions: [], enabledExtensionIds: [], unattended: true });
    if (adapter === "claude") {
      const scoped = await writeLaunchExtensions({ tool, harnessRoot: root, runId, runDir, projectId,
        cwd: join(root, "orchard"), extensions: [{ id: "fixture", kind: "plugin", source: "fixture",
          displayName: "Fixture", toolId: tool.id, detectedFrom: "manual", defaultEnabled: false }],
        enabledExtensionIds: [], unattended: true });
      expect(scoped.cliArgs).toContain("--settings");
      expect(scoped.extensionConfigPath).toBeUndefined();
    }
    const text = config.cliArgs.join(" ") + (config.env["OPENCODE_CONFIG_CONTENT"] ?? "");
    for (const name of ["list_tasks", "read_task", "list_runs", "read_run"]) expect(text).toContain(name);
    expect(text).not.toMatch(/tech_debt_capture|define_project_job|project_memory_capture|dangerously|approval_policy/);
  }
});

it.each(["generic", "grok"] as const)("delivers scoped reads to %s without broad auto-approval", async adapter => {
  const { normalizeTool, normalizeModelPool } = await import("../src/core/agents/config/normalize.ts");
  const { createAgentRunner } = await import("../src/runners/index.ts");
  const { runId, projectId } = await seed("orchard");
  await seed("foreign");
  const command = join(root, "fixture.cjs");
  await writeFile(command, `#!/usr/bin/env node
const input = process.argv[3] || "";
if (process.argv[2] === "mcp") process.exit(1);
if (process.env.HARNESS_UNATTENDED !== "1" || process.env.HARNESS_PROJECT_ID !== ${JSON.stringify(projectId)}) process.exit(3);
if (input.includes("foreign")) process.exit(2);
const results = input.split("Tool result: ").slice(1);
if (results.some(text => !text.includes("orchard"))) process.exit(4);
const reads = [["list_tasks", {}], ["read_task", {id:"orchard"}], ["list_runs", {}], ["read_run", {runId:process.env.HARNESS_RUN_ID}]];
if (results.length === 4) console.log("verified");
else {
  const [name, args] = reads[results.length];
  console.log(JSON.stringify({ mission_control_read: { name: input.includes("mutate") ? "tech_debt_capture" : name, arguments: args } }));
}
`, { mode: 0o700 });
  const tool = normalizeTool({ id: "fixture", command, enabled: true, adapter, readOnlyCommandTemplate: ["--safe", "{prompt}"] });
  const pool = normalizeModelPool({ id: "model", toolId: tool.id, enabled: true });
  const runner = createAgentRunner(tool.id, { tool, pool });
  const now = new Date().toISOString();
  const task = { id: "autonomy:project:" + projectId + ":review", projectId,
    source: "autonomy" as const, agent: tool.id, title: "Review", description: "", targets: [], links: [],
    messages: [], createdAt: now, updatedAt: now };
  const turn = (prompt: string) => runner.runTurn({
    task, cwd: root, harnessRoot: root, runId, runDir: join(root, "data/runs", runId), turnNumber: 1, prompt, mode: "plan"
  });
  expect((await turn("review")).reply).toBe("verified");
  expect((await turn("mutate")).blockedReason).toMatch(/tech_debt_capture/);
});

it("refuses direct mutation even if an unattended client bypasses discovery", async () => {
  const { resolveMissionControlLauncher } = await import("../src/mcp/launcher.ts");
  const { command, args } = resolveMissionControlLauncher();
  const { projectId, runId } = await seed("orchard");
  const calls = [
    { method: "tools/list" },
    { method: "tools/call", params: { name: "tech_debt_capture", arguments: { title: "Test", description: "Test" } } },
    { method: "tools/call", params: { name: "list_tasks", arguments: {} } }
  ];
  const output = execFileSync(command, args, {
    env: { ...process.env, HARNESS_ROOT: root, HARNESS_PROJECT_ID: projectId, HARNESS_RUN_ID: runId, HARNESS_UNATTENDED: "1" },
    input: calls.map((call, id) => JSON.stringify({ ...call, jsonrpc: "2.0", id })).join("\n") + "\n",
    encoding: "utf8", timeout: 10000
  });
  const messages = output.trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
  expect(messages[0].result.tools.every((t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint)).toBe(true);
  expect(messages[1].error.message).toMatch(/read.only/i);
  expect(JSON.stringify(messages[2].result)).toContain("orchard");
});

it("routes built-in OpenCode jobs through a dedicated default-deny agent", async () => {
  const { stubEnabledAgentToolsAsInstalled } = await import("./helpers/installed-agent-tools.ts");
  stubEnabledAgentToolsAsInstalled();
  const { resolveOperationLaunch } = await import("../src/core/agents/config/operation-launch.ts");
  const { writeLaunchExtensions } = await import("../src/mcp/launcher.ts");
  const { projectId, runId } = await seed("orchard");
  const { tool } = await resolveOperationLaunch(root, "autonomy:" + projectId + ":review", {
    launch: { toolId: "opencode", modelPoolId: "opencode-default" }
  });
  const config = await writeLaunchExtensions({ tool, harnessRoot: root, runId, runDir: join(root, "data/runs", runId),
    projectId, cwd: root, extensions: [], enabledExtensionIds: [], unattended: true });
  const agent = JSON.parse(config.env["OPENCODE_CONFIG_CONTENT"]!).agent["mc-review"];
  expect(tool.readOnlyCommandTemplate).toContain("mc-review");
  expect(agent.permission).toMatchObject({ "*": "deny", "mission-control_list_runs": "allow" });
});

it.each(["claude", "kiro", "cursor"] as const)("uses the actual stdio MCP server from a %s client fixture", async id => {
  const { builtinAgentConfigBundle } = await import("../src/core/agents/config/templates.ts");
  const { createAgentRunner } = await import("../src/runners/index.ts");
  const { runId, projectId } = await seed("orchard");
  await seed("foreign");
  const command = join(root, "client.cjs");
  const { unattendedClient } = await import("./helpers/unattended-client.ts");
  await writeFile(command, unattendedClient, { mode: 0o700 });
  const bundle = builtinAgentConfigBundle();
  const tool = { ...bundle.tools.find(entry => entry.id === id)!, command };
  const pool = bundle.pools.find(entry => entry.toolId === id)!;
  const runner = createAgentRunner(id, { tool, pool });
  const now = new Date().toISOString();
  const task = { id: "autonomy:project:" + projectId + ":review", projectId,
    source: "autonomy" as const, agent: id, title: "Review", description: "", targets: [], links: [],
    messages: [], createdAt: now, updatedAt: now };
  const result = await runner.runTurn({
    task, cwd: root, harnessRoot: root, runId, runDir: join(root, "data/runs", runId), turnNumber: 1, prompt: "review", mode: "plan"
  });
  expect(result.blockedReason).toBeUndefined();
  expect(result.reply).toContain("verified");
});

it("limits unattended maintenance reads to the active maintenance bucket", async () => {
  const foreign = await seed("foreign");
  const run = await createRun(root, { taskId: "autonomy:review", taskTitle: "Review", agent: "codex",
    startedAt: new Date().toISOString(), status: "running", artifacts: [] });
  const ctx = { root, runId: run.id, unattended: true };
  expect(JSON.stringify(await callTool(ctx, "list_runs", {}))).toContain(run.id);
  for (const name of ["list_tasks", "list_runs"]) {
    expect(JSON.stringify(await callTool(ctx, name, {}))).not.toContain("foreign");
  }
  await expect(callTool(ctx, "read_task", { id: "foreign" })).rejects.toThrow(/not found/i);
  await expect(callTool(ctx, "read_run", { runId: foreign.runId })).rejects.toThrow(/not found/i);
  await expect(callTool({ ...ctx, runId: foreign.runId }, "list_tasks", {})).rejects.toThrow(/active/i);
  await expect(callTool(ctx, "tech_debt_capture", {})).rejects.toThrow(/read.only/i);
});
