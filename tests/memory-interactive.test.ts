import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { InteractiveAgentRunner } from "../src/runners/interactive.ts";
import { completeInteractiveTurn, listInteractiveWaits, resetInteractiveControlForTests } from "../src/terminal/interactive-control.ts";

vi.mock("../src/terminal/interactive-launch.ts", () => ({
  buildInteractiveLaunch: () => ({ command: "fake", args: [], env: {} })
}));
const create = vi.fn(() => ({ id: "fake" }));
vi.mock("../src/terminal/manager.ts", () => ({
  getTerminalSessionManager: () => ({
    create,
    findByTaskId: () => undefined,
    subscribe: () => () => {},
    stopAndWait: async () => {},
    dispose: () => {}
  })
}));

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "interactive-client-"));
  await ensureHarnessRepository(root);
  create.mockClear();
});
afterEach(async () => {
  resetInteractiveControlForTests();
  await rm(root, { recursive: true, force: true });
});

function turn() {
  const { tools, pools } = builtinAgentConfigBundle();
  const runner = new InteractiveAgentRunner("claude", {
    tool: tools.find(tool => tool.id === "claude")!,
    pool: pools.find(pool => pool.toolId === "claude")!
  });
  return runner.runTurn({
    task: {
      id: "test", title: "Test", description: "", agent: "claude", source: "manual",
      links: [], targets: [], messages: [], createdAt: "", updatedAt: ""
    },
    mode: "plan", prompt: "hello", turnNumber: 1, runId: "one", harnessRoot: root, cwd: root, runDir: root,
    onActivity: () => { completeInteractiveTurn("test", { kind: "done" }); }
  });
}

it("blocks a registration conflict and releases the waiter before PTY creation", async () => {
  const file = join(root, "mcp-config.json");
  const original = JSON.stringify({ mcpServers: { "mission-control": { command: "external" } } });
  await writeFile(file, original);
  const result = await turn();
  expect(create.mock.calls.length).toBe(0);
  expect(result).toMatchObject({ exitCode: 1, interactive: true, operatorOutcome: "blocked" });
  expect(result.blockedReason).toMatch(/conflict/i);
  expect(listInteractiveWaits()).toEqual([]);
  expect(await readFile(file, "utf8")).toBe(original);
});

it("launches the configured interactive client and honors Done", async () => {
  expect(await turn()).toMatchObject({ exitCode: 0, operatorOutcome: "done" });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ args: ["--mcp-config", join(root, "mcp-config.json")] }));
  expect(listInteractiveWaits()).toEqual([]);
});
