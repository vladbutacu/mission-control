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

  it("renders the tiers, spending, run warnings and exceptions as buttons that name what they edit", async () => {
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
    for (const name of ["Main agent", "Light jobs", "Allowed models", "No-activity warning", "Long-running warning", "exception Ticket classification"]) {
      expect(html, name).toContain(`aria-label="Edit ${name}"`);
    }
    expect(html).toContain("4 min");
    expect(html).toContain("20 min");
    expect(html).toContain("Prefer free and included usage · metered allowed");
    // The saved intake override shows as the only exception, with its saved values and a source line.
    expect(html).toContain("Exceptions (1)");
    expect(html).toMatch(/Ticket classification[\s\S]*?Claude Code[\s\S]*?Agent and model set here/);
    expect(html).toContain("Same as Main agent");
    expect(html).not.toMatch(/>Edit</);
    // Closed rows render no dialog: it mounts on open, so fields start from the saved values.
    expect(html).not.toContain("edit-dialog");
  });

  it("describes where each part of a job comes from", async () => {
    stubBrowser();
    const { resolveJob, sourceLines, runsLine, aiJobs, isException, modelTag } = await import("../src/ui/features/settings/agents/tiers.ts");
    const tools = [
      normalizeTool({ id: "claude", displayName: "Claude Code", command: "claude", adapter: "claude", builtin: true }),
      normalizeTool({ id: "codex", displayName: "Codex", command: "codex", adapter: "codex", builtin: true })
    ];
    const pools = [
      normalizeModelPool({ id: "codex-fast", toolId: "codex", displayName: "Fast", modelArgs: [], enabled: true, cost: "free" }),
      normalizeModelPool({ id: "claude-default", toolId: "claude", displayName: "Claude (default)", modelArgs: [], enabled: true })
    ];
    const config = { tools, pools, profiles: [] } as unknown as AgentConfigBundle;
    const base = { ...settings, aiPreferences: { light: { toolId: "codex", modelPoolId: "codex-fast" }, "merge-request": { effort: "high" } } };
    const merge = resolveJob(base as never, config, "merge-request");
    expect(merge).toMatchObject({ tier: "light", toolName: "Codex", model: "Fast (free)", from: { tool: "light", model: "light", effort: "job" } });
    expect(sourceLines(merge.from, true)).toEqual(["Agent and model from Light jobs", "Effort set here"]);
    // A job on the Main agent ignores the light entry.
    expect(resolveJob(base as never, config, "quality-gate")).toMatchObject({ tier: "main", toolName: "Claude Code", from: { tool: "main" } });
    const jobs = aiJobs([], base as never);
    expect(jobs.map((job) => job.key)).not.toContain("terminal");
    // A terminal setting saved earlier stays visible as an exception.
    expect(aiJobs([], { ...base, aiPreferences: { terminal: { effort: "low" } } } as never).map((job) => job.key)).toContain("terminal");
    expect(runsLine(base as never, jobs, "light")).toBe("Runs: ticket classification, quick starts, +1");
    expect(isException(base as never, "merge-request")).toBe(true);
    expect(isException(base as never, "intake")).toBe(false);
    expect(modelTag(pools[0]!)).toBe("free");
    expect(modelTag(pools[1]!)).toBeNull();
  });

  it("keeps a row value on one line so a name like Codex never breaks", async () => {
    const { readFile } = await import("node:fs/promises");
    const css = await readFile(new URL("../src/ui/styles/overlays.css", import.meta.url), "utf8");
    const rule = /\n\.edit-row-value \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("flex: 0 0 auto");
    expect(rule).toContain("white-space: nowrap");
    expect(rule).toContain("overflow-wrap: normal");
  });
});
