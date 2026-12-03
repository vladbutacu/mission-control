import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeModelPool, normalizeTool } from "../src/core/agents/config/normalize.ts";
import type { AgentConfigBundle } from "../src/core/agents/config/types.ts";

const HIDDEN = new Set(["claude-haiku-fast"]);

vi.mock("../src/ui/features/settings/agents/use-detected.ts", () => ({
  supersededPoolIds: () => HIDDEN,
  useDetected: () => ({ detected: {}, unavailable: null, isScanning: () => false, scan: async () => {} })
}));

function stubBrowser(): void {
  vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() });
  vi.stubGlobal("document", { documentElement: { setAttribute: vi.fn() }, addEventListener: vi.fn() });
  vi.resetModules();
}

const claude = normalizeTool({ id: "claude", displayName: "Claude Code", command: "claude", adapter: "claude", builtin: true });
const codex = normalizeTool({ id: "codex", displayName: "Codex", command: "codex", adapter: "codex", builtin: true, enabled: false });
const pools = [
  normalizeModelPool({ id: "claude-default", toolId: "claude", displayName: "Claude (default)", modelArgs: [], enabled: true }),
  normalizeModelPool({ id: "claude-haiku-fast", toolId: "claude", displayName: "Haiku Fast Hidden", modelArgs: [], enabled: true }),
  normalizeModelPool({ id: "codex-default", toolId: "codex", displayName: "Codex (default)", modelArgs: [], enabled: true }),
  normalizeModelPool({ id: "codex-mini", toolId: "codex", displayName: "Codex Mini", modelArgs: [], enabled: true })
];
const config = { tools: [claude, codex], pools, profiles: [], routingPolicy: { costPreference: "balanced", allowMetered: false } } as unknown as AgentConfigBundle;
const base = {
  defaultAgent: "claude",
  activityThresholds: { staleMs: 240_000, longRunMs: 1_200_000 },
  theme: "dark",
  projectsRoot: "/tmp/projects"
};

describe("Agents tiers, superseded models and the tools list", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("never shows a superseded saved model as in use, in the Light card or in an exception", async () => {
    stubBrowser();
    const state = await import("../src/ui/app/state.ts");
    const { AgentDefaults } = await import("../src/ui/features/settings/agents/defaults.tsx");
    const settings = {
      ...base,
      aiPreferences: {
        light: { toolId: "claude", modelPoolId: "claude-haiku-fast" },
        "merge-request": { toolId: "claude", modelPoolId: "claude-haiku-fast" }
      }
    };
    state.ui.data = { settings, agents: [], autonomyJobs: [], projects: [], agentConfig: config } as never;
    const html = renderToString(h(AgentDefaults, { settings: settings as never, applyPatch: async () => {} }));
    expect(html).not.toContain("Haiku Fast Hidden");
    expect(html).not.toContain("claude-haiku-fast");
    expect(html.match(/Saved model is unavailable/g)?.length).toBe(2);
    expect(html).toContain("Automatic model");
  });

  it("lists every tool with its own switch, and says Off for a tool that is off", async () => {
    stubBrowser();
    const state = await import("../src/ui/app/state.ts");
    const { ToolsAndModels, poolLine } = await import("../src/ui/features/settings/agents/tools-models.tsx");
    state.ui.data = { settings: base, agents: [], autonomyJobs: [], projects: [], agentConfig: config } as never;
    const html = renderToString(h(ToolsAndModels, {}));
    expect(html).toMatch(/aria-label="Claude Code enabled"[^>]*checked/);
    expect(html).toMatch(/aria-label="Codex enabled"/);
    expect(html).not.toMatch(/aria-label="Codex enabled"[^>]*checked/);
    expect(html).toContain("2 of 2 models in pool");
    expect(html).toContain("1 of 2 on");
    expect(poolLine(config, claude, undefined)).toBe("2 of 2 models in pool");
    // Detection that supersedes a model takes it out of the count; an off tool has no count at all.
    const detected = { toolId: "claude", status: "ok", provider: { id: "x", label: "X", isOverride: true }, sources: [], models: [], supersededPoolIds: ["claude-haiku-fast"], scannedAt: "" };
    expect(poolLine(config, claude, detected as never)).toBe("1 of 1 models in pool");
    expect(poolLine(config, codex, undefined)).toBe("Off");
    expect(html).toMatch(/Codex[\s\S]*?>Off</);
  });
});
