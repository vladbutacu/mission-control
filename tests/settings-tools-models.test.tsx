import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeModelPool, normalizeTool } from "../src/core/agents/config/normalize.ts";
import type { AgentConfigBundle } from "../src/core/agents/config/types.ts";
import {
  fetchDetected, groupByProvider, isStale, poolForModel, pooledWithoutDetection,
  toolChip, toolRowLines, visiblePools, type DetectedTool
} from "../src/ui/features/settings/agents/detected.ts";
import { ToolDetail } from "../src/ui/features/settings/agents/tool-detail.tsx";
import { addPool, PooledModelRow } from "../src/ui/features/settings/agents/tool-models.tsx";

// Fixtures follow the real values in the approved findings (section 3); invented counts are marked.
const AT = "2026-12-03T14:08:00.000Z";
const claude: DetectedTool = {
  toolId: "claude",
  status: "ok",
  provider: { id: "zai", label: "Z.AI (GLM)", host: "api.z.ai", isOverride: true },
  sources: [{ kind: "settings-file", path: "~/.claude/settings.json", keys: ["ANTHROPIC_BASE_URL"] }],
  models: [
    { id: "glm-5.4[1m]", provider: "zai", role: "opus", verification: "verified", verifiedBy: "config" },
    { id: "glm-5.4[1m]", provider: "zai", role: "sonnet", verification: "verified", verifiedBy: "config" },
    { id: "glm-5.3-flash", provider: "zai", role: "haiku", verification: "verified", verifiedBy: "config", inPoolId: "claude-glm-5.3-flash" }
  ],
  supersededPoolIds: ["claude-sonnet", "claude-opus"],
  scannedAt: AT
};
const opencode: DetectedTool = {
  toolId: "opencode",
  status: "ok",
  provider: { id: "multi", label: "4 providers", isOverride: false },
  sources: [{ kind: "cli-list", path: "opencode models" }],
  models: [
    { id: "gpt-5", provider: "openai", verification: "verified", verifiedBy: "tool-list" },
    { id: "glm-5.3", provider: "zai-coding-plan", verification: "verified", verifiedBy: "tool-list" },
    { id: "glm-5.4", provider: "zai-coding-plan", verification: "verified", verifiedBy: "tool-list" },
    { id: "qwen/qwen3.5-9b", provider: "lmstudio", verification: "verified", verifiedBy: "tool-list" }
  ],
  supersededPoolIds: [],
  scannedAt: AT
};
const cursorBroken: DetectedTool = {
  toolId: "cursor", status: "broken-install",
  provider: { id: "unknown", label: "Can't detect", isOverride: false }, sources: [], models: [],
  error: "~/.local/bin/cursor-agent points to a missing file", supersededPoolIds: [], scannedAt: AT
};
const kiroSignIn: DetectedTool = { ...cursorBroken, toolId: "kiro", status: "needs-login", error: undefined } as DetectedTool;
const codexUnreadable: DetectedTool = {
  ...cursorBroken, toolId: "codex", status: "read-error", error: "Couldn't read ~/.codex/config.toml"
};
const opencodeStale: DetectedTool = { ...opencode, error: "The list command timed out.", scannedAt: "2026-12-03T13:02:00.000Z" };

function pool(id: string, toolId: string, modelId: string, extra: Record<string, unknown> = {}) {
  return normalizeModelPool({ id, toolId, displayName: id, modelArgs: ["--model", modelId], enabled: true, ...extra });
}

function bundle(): AgentConfigBundle {
  return {
    tools: [normalizeTool({ id: "claude", displayName: "Claude Code", command: "claude", adapter: "claude", builtin: true })],
    pools: [
      pool("claude-glm-5.3-flash", "claude", "glm-5.3-flash"),
      pool("claude-sonnet", "claude", "claude-sonnet"),
      pool("claude-opus", "claude", "claude-opus"),
      pool("claude-by-hand", "claude", "my-own-model")
    ],
    profiles: []
  } as unknown as AgentConfigBundle;
}

function renderDetail(detected: DetectedTool | undefined): string {
  const config = bundle();
  const tool = config.tools[0]!;
  return renderToString(h(ToolDetail, {
    tool, config, detected, scanning: false, presence: undefined, extensions: [], usage: undefined,
    onRescan() {}, onSetupDone() {}, onBack() {}, onRefreshUsage() {}, onRefreshExtensions() {}
  }));
}

describe("tools and models: what each tool really uses", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("names provider, source and models on each tool row", () => {
    expect(toolChip(claude, false)).toEqual({ text: "Override", tone: "ok" });
    expect(toolChip(opencode, false)).toEqual({ text: "Detected", tone: "ok" });
    expect(toolChip(undefined, true)).toEqual({ text: "Scanning", tone: "info" });
    const lines = toolRowLines(claude, 4, false);
    expect(lines.provider).toBe("Z.AI (GLM)");
    expect(lines.source).toBe("From ~/.claude/settings.json (env)");
    expect(lines.models).toBe("opus, sonnet → glm-5.4[1m] · haiku → glm-5.3-flash");
    expect(toolRowLines(opencode, 0, false).models).toBe("4 models · openai 1 · zai-coding-plan 2 · lmstudio 1");
  });

  it("says every failure in words and keeps the saved models", () => {
    expect(toolChip(cursorBroken, false)?.text).toBe("Broken install");
    expect(toolChip(kiroSignIn, false)?.text).toBe("Needs sign-in");
    expect(toolChip(codexUnreadable, false)?.text).toBe("Can't read");
    expect(toolRowLines(cursorBroken, 3, false).models).toBe("3 saved models, as saved");
    expect(toolRowLines(kiroSignIn, 1, false).provider).toBe("Sign in to list models");
    expect(isStale(opencodeStale)).toBe(true);
    expect(isStale(opencode)).toBe(false);
    const broken = renderDetail(cursorBroken);
    expect(broken).toContain("Install looks broken.");
    expect(broken).toContain("points to a missing file");
    expect(renderDetail(kiroSignIn)).toContain("Sign in to list Claude Code");
    expect(renderDetail(codexUnreadable)).toContain("Showing saved models instead.");
    expect(renderDetail(opencodeStale)).toContain("Showing the last scan, as of");
  });

  it("hides superseded pools everywhere, without deleting anything", () => {
    const config = bundle();
    const visible = visiblePools(claude, config.pools).map((entry) => entry.id);
    expect(visible).toEqual(["claude-glm-5.3-flash", "claude-by-hand"]);
    expect(config.pools).toHaveLength(4);
    expect(visiblePools(undefined, config.pools)).toHaveLength(4);
    expect(pooledWithoutDetection(claude, config.pools).map((entry) => entry.id)).toEqual(["claude-by-hand"]);
    const html = renderDetail(claude);
    expect(html).not.toContain("claude-sonnet");
    expect(html).not.toContain("Anthropic model");
    expect(html).not.toContain("from the built-in list");
    expect(html).toContain("claude-by-hand");
  });

  it("carries no explanatory sentence in the tool detail, and keeps tags in normal case", () => {
    const html = renderDetail(claude);
    for (const text of ["means the model can be picked", "Install and switch", "Uses Z.AI", "Passed to", "Detected from each tool"]) {
      expect(html, text).not.toContain(text);
    }
    expect(html).not.toMatch(/>UNKNOWN</);
    expect(html).toContain("Identity ");
    expect(html).toContain("Models it can use");
  });

  it("matches detected models to the pool by the server link, then by model id", () => {
    const pools = bundle().pools;
    expect(poolForModel(claude.models[2]!, pools)?.id).toBe("claude-glm-5.3-flash");
    expect(poolForModel({ id: "my-own-model", provider: "x", verification: "unknown", verifiedBy: "template" }, pools)?.id).toBe("claude-by-hand");
    expect(poolForModel(claude.models[0]!, pools)).toBeUndefined();
  });

  it("offers Add to pool only for models that are not in the pool", () => {
    const html = renderDetail(claude);
    expect(html).toContain('aria-label="Add glm-5.4[1m] to pool"');
    expect(html).not.toContain('aria-label="Add glm-5.3-flash to pool"');
    // The switch says a model is in the pool; verified models carry no chip.
    expect(html).not.toContain("In pool");
    expect(html).not.toContain("verified · set in settings");
  });

  it("lets a saved model be removed from the pool, and keeps built-in models switch-only", () => {
    const html = renderDetail(claude);
    expect(html).toContain('aria-label="Remove claude-glm-5.3-flash from the pool"');
    expect(html).toContain('aria-label="Remove claude-by-hand from the pool"');
    const builtin = renderToString(h(PooledModelRow, { pool: pool("claude-sonnet-5", "claude", "claude-sonnet-5", { builtin: true }) }));
    expect(builtin).not.toContain("Remove");
    expect(builtin).toContain('aria-label="claude-sonnet-5 enabled"');
  });

  it("saves and matches overlapping FreeHand models by provider", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await addPool("freehand", "GPT-5", "gpt-5", {}, "openai-responses");
    await addPool("freehand", "GPT-5", "gpt-5", {}, "copilot");
    const [openai, copilot] = fetchMock.mock.calls.map(([, options]) => normalizeModelPool(JSON.parse(String(options.body))));
    expect(openai!.id).not.toBe(copilot!.id);
    expect(openai!.displayName).not.toBe(copilot!.displayName);
    expect(copilot!.modelArgs).toEqual(["--provider", "copilot", "--model", "gpt-5"]);
    expect(poolForModel({ id: "gpt-5", provider: "copilot", verification: "verified", verifiedBy: "tool-list" }, [openai!, copilot!])?.id).toBe(copilot!.id);
  });

  it("groups many models by provider with a filter", () => {
    expect(groupByProvider(opencode.models).map((group) => [group.provider, group.models.length])).toEqual([
      ["openai", 1], ["zai-coding-plan", 2], ["lmstudio", 1]
    ]);
    const html = renderDetail(opencode);
    expect(html).toContain('aria-label="Filter models"');
    expect(html).toContain("zai-coding-plan");
  });

  it("shows a per-tool Re-scan and no detection-only buttons that edit saved config", () => {
    const html = renderDetail(claude);
    expect(html).toContain("Re-scan Claude Code");
    expect(html).not.toContain("Discover models");
  });

  it("asks the server for one tool and skips its cache on Re-scan", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([claude]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchDetected({ toolId: "claude", refresh: true })).toEqual([claude]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/agent-config/detected?tool=claude&refresh=1");
    await fetchDetected();
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/agent-config/detected");
    await fetchDetected({ projectId: "p1" });
    expect(fetchMock.mock.calls[2]?.[0]).toBe("/api/agent-config/detected?project=p1");
  });
});

it("shows editable classification, source and billing for an unfamiliar model", async () => {
  const { PooledModelRow } = await import("../src/ui/features/settings/agents/tool-models.tsx");
  const model = pool("third", "opencode", "vendor/new", { cost: "included", intelligence: "standard",
    profile: { version: 1, description: "Contract tests", strengths: ["code"] } });
  const html = renderToString(h(PooledModelRow, { pool: model }));
  expect(html).toContain("Standard");
  expect(html).toContain("Included");
  expect(html).toContain("Manual");
});
