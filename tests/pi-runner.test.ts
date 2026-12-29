import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { resolveStepRouting } from "../src/core/agents/stage-agents.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import type { HarnessTask } from "../src/core/types.ts";
import { createAgentRunner } from "../src/runners/index.ts";
import { HeadlessAgentRunner } from "../src/runners/headless.ts";
import { InteractiveAgentRunner } from "../src/runners/interactive.ts";

const bundle = builtinAgentConfigBundle();
const tool = bundle.tools.find(t => t.id === "pi")!;
const pool = bundle.pools.find(p => p.id === "pi-default")!;

it("selects the Pi pool for pinned workflow steps", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-routing-"));
  try {
    await ensureHarnessRepository(root);
    for (const step of ["plan", "implement", "review"]) {
      const result = await resolveStepRouting(root, "code-feature", step, { [step]: "pi" }, { [step]: "pi-default" },
        undefined, undefined, undefined, {}, { installedToolIds: new Set(["pi"]), unavailableToolIds: new Set() });
      expect(result).toMatchObject({ toolId: "pi", modelPoolId: "pi-default" });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("routes Pi authoring to a terminal and read-only steps to print mode", () => {
  const agent = (mode: "execute" | "plan") => createAgentRunner("pi", { tool, pool }, {
    stepContext: { stepKind: "agent_turn", mode }
  });
  expect(agent("execute")).toBeInstanceOf(InteractiveAgentRunner);
  expect(agent("plan")).toBeInstanceOf(HeadlessAgentRunner);
});

it("rejects a zero-exit interrupted review without injecting another CLI's MCP flags", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-runner-"));
  try {
    await ensureHarnessRepository(root);
    const command = join(root, "fixture");
    await writeFile(command, `#!/usr/bin/env node
if (process.argv.includes("--help")) console.log("--tools --no-extensions --no-mcp --no-approve");
else if (!process.argv.includes("--version")) {
  process.stdin.resume();
  console.log(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"aborted",content:[{type:"text",text:"partial"}]}}));
  console.log(JSON.stringify({type:"agent_end"}));
}`, { mode: 0o755 });
    const runner = createAgentRunner("pi", { tool: { ...tool, command }, pool }, { stepContext: { stepKind: "review", reviewer: true } });
    const result = await runner.runTurn({
      task: { id: "pi-task", targets: [] } as unknown as HarnessTask,
      prompt: "review", cwd: root, harnessRoot: root, runId: "test", runDir: root, turnNumber: 1
    });
    expect(result.command).toContain("--tools read,grep,find,ls");
    expect(result.command).not.toContain("mcp_servers");
    expect(result.exitCode).toBe(1);
    expect(result.blockedReason).toMatch(/aborted/);
    expect(result.reply).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["nonzero", "wrong-session", "legacy-commands"])("protects the task against %s", async scenario => {
  const root = await mkdtemp(join(tmpdir(), "pi-guard-"));
  try {
    await ensureHarnessRepository(root);
    const command = join(root, "fixture");
    const id = "33e09728-64cb-4348-8733-11d3b2838cb9";
    if (scenario === "legacy-commands") await mkdir(join(root, ".pi", "commands"), { recursive: true });
    await writeFile(command, `#!/usr/bin/env node
if (process.argv.includes("--help")) {
  if (process.cwd() === require("path").dirname(process.argv[1])) require("fs").writeFileSync("probed", "");
  console.log("--tools --no-extensions --no-mcp --no-approve");
} else if (!process.argv.includes("--version")) {
  process.stdin.resume();
  console.log(JSON.stringify({type:"session",id:"${id}"}));
  console.log(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"stop",content:[{type:"text",text:"answer"}]}}));
  console.log(JSON.stringify({type:"agent_end",willRetry:false}));
  console.log(JSON.stringify({type:"agent_settled",aborted:false}));
  process.exitCode = ${scenario === "nonzero" ? 2 : 0};
}`, { mode: 0o755 });
    const runner = new HeadlessAgentRunner("pi", { tool: { ...tool, command }, pool });
    const observed: string[] = [];
    const result = await runner.runTurn({
      task: { targets: [] } as unknown as HarnessTask,
      prompt: "plan", mode: "plan", cwd: root, turnNumber: 1, onSessionId: id => observed.push(id),
      ...(scenario === "wrong-session" ? { sessionId: "a1b20728-64cb-4348-8733-11d3b2838cb9" } : {})
    });
    expect(result.reply).toBe("");
    expect(result.exitCode).not.toBe(0);
    expect(observed).toEqual([]);
    expect(result.sessionId).not.toBe(id);
    expect(existsSync(join(root, "probed"))).toBe(false);
    if (scenario === "legacy-commands") expect(result.blockedReason).toMatch(/\.pi\/commands/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
