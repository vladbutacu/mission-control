import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeModelPool, normalizeTool } from "../src/core/agents/config/normalize.ts";
import type { AgentConfigBundle } from "../src/core/agents/config/types.ts";

function stubBrowser(): void {
  vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() });
  vi.stubGlobal("document", { documentElement: { setAttribute: vi.fn() }, addEventListener: vi.fn() });
  vi.resetModules();
}

const settings = {
  defaultAgent: "claude",
  activityThresholds: { staleMs: 240_000, longRunMs: 1_200_000 },
  theme: "dark",
  projectsRoot: "/tmp/projects",
  aiPreferences: { intake: { toolId: "claude", effort: "low" } }
};

describe("settings defaults and overrides", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("renders each default and override as one row button that names what it edits", async () => {
    stubBrowser();
    const state = await import("../src/ui/app/state.ts");
    const { AgentDefaults } = await import("../src/ui/features/settings/agents/defaults.tsx");
    const tool = normalizeTool({ id: "claude", displayName: "Claude Code", command: "claude", adapter: "claude", builtin: true });
    const pool = normalizeModelPool({ id: "claude-default", toolId: "claude", displayName: "Claude (default)", modelArgs: [], enabled: true });
    state.ui.data = {
      settings, agents: [], autonomyJobs: [], projects: [],
      agentConfig: { tools: [tool], pools: [pool], profiles: [], routingPolicy: { costPreference: "included-first", allowMetered: true } } as unknown as AgentConfigBundle
    } as never;
    const html = renderToString(h(AgentDefaults, { settings: settings as never, applyPatch: async () => {} }));
    for (const name of ["Default agent", "Spending", "Run warnings", "Ticket classification", "Quick starts", "Agent terminal"]) {
      expect(html, name).toContain(`aria-label="Edit ${name}"`);
    }
    expect(html).toContain("4 min · 20 min");
    expect(html).toContain("Prefer free and included usage · metered allowed");
    // The saved override is shown, an unset one inherits, and no row is an "Edit" button.
    expect(html).toMatch(/Ticket classification[\s\S]*?Overridden[\s\S]*?Claude Code · low/);
    expect(html).toContain("Inherits default");
    expect(html).not.toMatch(/>Edit</);
    // Closed rows render no dialog: it mounts on open, so fields start from the saved values.
    expect(html).not.toContain("settings-dialog");
  });

  it("disables metered spillover in the Spending dialog when extra spending is prohibited", async () => {
    stubBrowser();
    const state = await import("../src/ui/app/state.ts");
    const { AgentDefaults } = await import("../src/ui/features/settings/agents/defaults.tsx");
    state.ui.data = {
      settings, agents: [], autonomyJobs: [], projects: [],
      agentConfig: { tools: [], pools: [], profiles: [], routingPolicy: { costPreference: "no-extra-spend", allowMetered: false } } as unknown as AgentConfigBundle
    } as never;
    const html = renderToString(h(AgentDefaults, { settings: settings as never, applyPatch: async () => {} }));
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*disabled/);
  });
});
