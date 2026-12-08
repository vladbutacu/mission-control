import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { routeAgent } from "../src/core/agents/config/optimizer.ts";
import { launchModeFailure } from "../src/runners/adapter.ts";
import { setupShellCommand } from "../src/ui/features/settings/agents/tool-setup.ts";

it("exposes FreeHand as an opt-in ACP agent with browser sign-in", () => {
  const bundle = builtinAgentConfigBundle();
  const tool = bundle.tools.find(({ id }) => id === "freehand")!;
  expect(tool).toMatchObject({ command: "freehand", adapter: "acp", enabled: false });
  expect(setupShellCommand(tool, "login")).toBe("freehand login chatgpt --default");
});

it("routes only explicitly selected FreeHand execution and rejects read-only turns", () => {
  const bundle = builtinAgentConfigBundle();
  const tool = bundle.tools.find(({ id }) => id === "freehand")!;
  expect(tool).toBeDefined();
  tool.enabled = true;
  const usage = { snapshots: [], refreshedAt: new Date().toISOString() };
  const request = { role: "author", installedToolIds: new Set(["freehand"]), executionMode: "execute" as const };
  expect(routeAgent(bundle, usage, request)).toBeNull();
  expect(routeAgent(bundle, usage, { ...request, preferredToolId: "freehand" })?.toolId).toBe("freehand");
  for (const mode of ["plan", "classify"] as const) {
    expect(launchModeFailure(tool, mode)).toMatch(/read-only/);
    expect(routeAgent(bundle, usage, { ...request, preferredToolId: "freehand", executionMode: mode })).toBeNull();
  }
});
