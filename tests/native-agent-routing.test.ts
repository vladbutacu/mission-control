import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { routeAgent } from "../src/core/agents/config/optimizer.ts";
import { resolveInstalledToolIds } from "../src/core/agents/runtime/installed.ts";
import { createAgentRunner } from "../src/runners/index.ts";

it("requires explicit native selection and holds the selection when the plan agent is unavailable", () => {
  const bundle = builtinAgentConfigBundle();
  const native = bundle.tools.find((t) => t.id === "mission-control")!;
  expect(native?.displayName).toBe("Mission Control Agent");
  const pool = bundle.pools.find((p) => p.toolId === native.id)!;
  const installed = resolveInstalledToolIds(bundle.tools, ".", () => ({ command: null }));
  expect(installed.has(native.id)).toBe(true);
  const usage = { snapshots: [], refreshedAt: new Date().toISOString() };
  const base = { role: "author", installedToolIds: installed };
  expect(routeAgent(bundle, usage, base)).toBeNull();
  expect(routeAgent(bundle, usage, { ...base, preferredToolId: native.id })?.toolId).toBe(native.id);
  expect(
    routeAgent(bundle, usage, { ...base, installedToolIds: new Set(["codex"]), preferredToolId: native.id })
  ).toBeNull();
  expect(createAgentRunner(native.id, { tool: native, pool }).constructor.name).toBe("NativeAgentRunner");
});
