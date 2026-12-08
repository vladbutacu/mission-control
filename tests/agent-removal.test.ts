import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { resolveInstalledToolIds } from "../src/core/agents/runtime/installed.ts";

it("offers external agents without the built-in Mission Control Agent", () => {
  const bundle = builtinAgentConfigBundle();
  expect(bundle.tools.map((tool) => tool.id)).not.toContain("mission-control");
  expect(bundle.pools.map((pool) => pool.toolId)).not.toContain("mission-control");
  const installed = resolveInstalledToolIds(bundle.tools, ".", (tool) => ({ command: tool.id === "codex" ? "codex" : null }));
  expect(installed.has("codex")).toBe(true);
});

it("loads external agents from a configuration containing the retired agent", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { ensureHarnessRepository } = await import("../src/core/bootstrap/repository.ts");
  const { loadAgentConfig } = await import("../src/core/agents/config/store.ts");
  const root = await mkdtemp(path.join(tmpdir(), "mc-agent-removal-"));
  try {
    await ensureHarnessRepository(root);
    const bundle = builtinAgentConfigBundle();
    const stored = { ...bundle, tools: [...bundle.tools, { id: "mission-control", displayName: "Mission Control Agent", adapter: "native", command: "mission-control" }], pools: [...bundle.pools, { id: "mission-control-chatgpt", toolId: "mission-control" }] };
    await writeFile(path.join(root, "data/state/agent-config.json"), JSON.stringify(stored));
    const loaded = await loadAgentConfig(root);
    expect(loaded.tools.map((tool) => tool.id)).toContain("codex");
    expect(loaded.tools.map((tool) => tool.id)).not.toContain("mission-control");
    expect(loaded.pools.map((pool) => pool.toolId)).not.toContain("mission-control");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retains a custom external agent using the former agent ID", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { ensureHarnessRepository } = await import("../src/core/bootstrap/repository.ts");
  const { loadAgentConfig } = await import("../src/core/agents/config/store.ts");
  const root = await mkdtemp(path.join(tmpdir(), "mc-custom-agent-"));
  try {
    await ensureHarnessRepository(root);
    const bundle = builtinAgentConfigBundle();
    const custom = { id: "mission-control", displayName: "Custom", adapter: "generic", command: "custom", builtin: false };
    await writeFile(path.join(root, "data/state/agent-config.json"), JSON.stringify({ ...bundle, tools: [...bundle.tools, custom] }));
    expect((await loadAgentConfig(root)).tools).toContainEqual(expect.objectContaining(custom));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("loads an older configuration with no model pools", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { ensureHarnessRepository } = await import("../src/core/bootstrap/repository.ts");
  const { loadAgentConfig } = await import("../src/core/agents/config/store.ts");
  const root = await mkdtemp(path.join(tmpdir(), "mc-agent-no-pools-"));
  try {
    await ensureHarnessRepository(root);
    const bundle = builtinAgentConfigBundle();
    const retired = { id: "mission-control", displayName: "Mission Control Agent", adapter: "native", command: "mission-control" };
    await writeFile(path.join(root, "data/state/agent-config.json"), JSON.stringify({ tools: [...bundle.tools, retired], profiles: bundle.profiles }));
    expect((await loadAgentConfig(root)).tools.map((tool) => tool.id)).toContain("codex");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
