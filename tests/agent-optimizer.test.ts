import { describe, expect, it } from "vitest";

import { normalizeBundle } from "../src/core/agents/config/normalize.ts";
import { buildLaunchArgs } from "../src/runners/adapter.ts";
import {
  formatNoRouteMessage,
  formatPinRouteFailure,
  evaluateRoute,
  poolSupportsEffort,
  routeAgent,
  validatePinnedPool,
  type RouteRequest
} from "../src/core/agents/config/optimizer.ts";
import { poolSupportsFeature } from "../src/core/agents/config/pool-features.ts";
import { capacityStatus } from "../src/core/agents/config/usage.ts";
import type { UsageSnapshots } from "../src/core/agents/config/usage.ts";
import type { AgentConfigBundle } from "../src/core/agents/config/types.ts";
import { buildRouteRequest } from "../src/core/agents/stage-routing.ts";

function bundle(): AgentConfigBundle {
  return normalizeBundle({
    tools: [
      { id: "claude", command: "claude", adapter: "claude", usage: { kind: "usage-only" } },
      { id: "codex", command: "codex", adapter: "codex", usage: { kind: "quota", period: "weekly", limit: 100 } },
      { id: "kilo", command: "kilo", adapter: "generic", usage: { kind: "usage-only" } }
    ],
    pools: [
      {
        id: "claude-default",
        toolId: "claude",
        capabilities: ["author"],
        tier: "paid",
        modelArgs: ["--model", "claude-sonnet-5"],
        usage: { kind: "usage-only" }
      },
      {
        id: "codex-default",
        toolId: "codex",
        capabilities: ["author"],
        tier: "paid",
        modelArgs: ["--model", "gpt-5"],
        usage: { kind: "quota", period: "weekly", limit: 100 }
      },
      {
        id: "kilo-free",
        toolId: "kilo",
        capabilities: ["author"],
        tier: "free",
        usage: { kind: "usage-only" }
      }
    ],
    profiles: [{ role: "author", requiredCapability: "author" }]
  });
}

function usage(snapshots: UsageSnapshots["snapshots"], refreshedAt?: string): UsageSnapshots {
  return { snapshots, refreshedAt: refreshedAt ?? new Date().toISOString() };
}

describe("superseded pools (provider override)", () => {
  it("never routes or pins a superseded pool and explains why", () => {
    const config = bundle();
    const request: RouteRequest = {
      role: "author",
      preferredToolId: "claude",
      supersededPoolIds: new Set(["claude-default"])
    };
    const result = routeAgent(config, usage([]), request);
    expect(result?.toolId).not.toBe("claude");
    expect(result?.explanation.rejected).toContainEqual(
      expect.objectContaining({ modelPoolId: "claude-default", reason: "superseded-by-override" })
    );
    const pin = validatePinnedPool(config, usage([]), request, "claude", "claude-default");
    expect(pin).toMatchObject({ ok: false, reason: "superseded-by-override" });
    // Saved config is untouched.
    expect(config.pools.some((pool) => pool.id === "claude-default")).toBe(true);
  });
});

describe("routing optimizer", () => {
  it("routes read-only planning around disabled and unverified adapters before launch", () => {
    const planningBundle = normalizeBundle({
      tools: [
        { id: "kiro", command: "kiro", adapter: "generic", enabled: false },
        { id: "opencode", command: "opencode", adapter: "opencode" },
        {
          id: "codex", command: "codex", adapter: "codex",
          supportsEffort: true,
          cli: {
            effortConfigKey: "model_reasoning_effort",
            permissionModes: { plan: "read-only", execute: "workspace-write" }
          }
        }
      ],
      pools: [
        { id: "kiro-default", toolId: "kiro", capabilities: ["author"], tier: "free" },
        { id: "opencode-default", toolId: "opencode", capabilities: ["author"], tier: "free" },
        { id: "codex-default", toolId: "codex", capabilities: ["author"], tier: "paid" }
      ],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });
    const request = buildRouteRequest("author", "frontend-ui-change", {
      id: "ux_scope", kind: "conversation", agent: "kiro", approval: "none", effort: "medium"
    }, "kiro");
    expect(request).toMatchObject({ executionMode: "plan", desiredEffort: "medium" });

    const result = routeAgent(planningBundle, usage([]), request);

    expect(result?.toolId).toBe("codex");
    expect(result?.explanation.rejected).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolId: "kiro", reason: "tool-disabled" }),
      expect.objectContaining({ toolId: "opencode", reason: "unsupported-mode" })
    ]));
    const codex = planningBundle.tools.find((tool) => tool.id === result?.toolId)!;
    const pool = planningBundle.pools.find((entry) => entry.id === result?.modelPoolId)!;
    const launch = buildLaunchArgs(codex, pool, {
      mode: "plan", prompt: "inspect", cwd: "/work",
      ...(result?.effectiveEffort ? { effort: result.effectiveEffort } : {})
    });
    expect(launch.args.slice(launch.args.indexOf("-s"), launch.args.indexOf("-s") + 2)).toEqual([
      "-s", "read-only"
    ]);
    expect(launch.args).toContain("model_reasoning_effort=medium");
  });

  it("fails closed when Codex is configured with a writable planning sandbox", () => {
    const unsafe = normalizeBundle({
      tools: [{
        id: "codex", command: "codex", adapter: "codex",
        cli: { permissionModes: { plan: "workspace-write", execute: "workspace-write" } }
      }],
      pools: [{ id: "codex-default", toolId: "codex", capabilities: ["author"], tier: "paid" }],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });
    const result = routeAgent(unsafe, usage([]), { role: "author", executionMode: "plan" });
    expect(result).toBeNull();
    expect(formatNoRouteMessage(unsafe, "author", usage([]), { role: "author", executionMode: "plan" })).toMatch(/read.only/i);
  });

  it("requires known advanced reasoning and resolves the effective effort", () => {
    const models = normalizeBundle({
      tools: [{ id: "codex", command: "codex", adapter: "codex", supportsEffort: true }],
      pools: [
        { id: "custom", toolId: "codex", capabilities: ["author"], tier: "free", effortSettings: { kind: "unknown" } },
        { id: "standard", toolId: "codex", capabilities: ["author"], tier: "free", intelligence: "standard" },
        {
          id: "advanced-fixed", toolId: "codex", capabilities: ["author"], tier: "paid",
          intelligence: "advanced", effortSettings: { kind: "fixed", value: "high" }
        }
      ],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });

    const result = routeAgent(models, usage([]), {
      role: "author", minimumReasoningClass: "advanced", desiredEffort: "high"
    });

    expect(result).toMatchObject({ modelPoolId: "advanced-fixed", effectiveEffort: "high" });
    expect(result?.explanation.rejected).toEqual(expect.arrayContaining([
      expect.objectContaining({ modelPoolId: "custom", reason: "missing-reasoning-class" }),
      expect.objectContaining({ modelPoolId: "standard", reason: "missing-reasoning-class" })
    ]));
  });

  it("blocks a lower-class route and exposes it only as an explicit alternative", () => {
    const models = normalizeBundle({
      tools: [{ id: "codex", command: "codex", adapter: "codex" }],
      pools: [{
        id: "codex-standard", toolId: "codex", capabilities: ["author"], tier: "free", intelligence: "standard"
      }],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });

    expect(evaluateRoute(models, usage([]), {
      role: "author", minimumReasoningClass: "advanced"
    })).toMatchObject({
      status: "blocked", reason: "reasoning-class", requiredReasoningClass: "advanced",
      alternatives: [{ modelPoolId: "codex-standard", qualityException: true }]
    });
  });

  it("does not inject a desired effort into a model with unknown effort behavior", () => {
    const models = normalizeBundle({
      tools: [{ id: "codex", command: "codex", adapter: "codex", supportsEffort: true }],
      pools: [{
        id: "custom", toolId: "codex", capabilities: ["author"], tier: "paid",
        intelligence: "standard", effortSettings: { kind: "unknown" }
      }],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });
    const request = { role: "author", desiredEffort: "high" } as const;
    const result = routeAgent(models, usage([]), request);

    expect(result?.effectiveEffort).toBeUndefined();
    expect(poolSupportsEffort(models.tools[0]!, models.pools[0]!)).toBe(false);
  });

  it("applies persisted no-extra-spend policy and requires metered opt-in", () => {
    const models = normalizeBundle({
      tools: [
        { id: "metered", command: "metered", adapter: "generic" },
        { id: "included", command: "included", adapter: "generic" },
        { id: "unknown", command: "unknown", adapter: "generic" }
      ],
      pools: [
        { id: "metered-model", toolId: "metered", capabilities: ["author"], tier: "free", cost: "metered" },
        { id: "included-model", toolId: "included", capabilities: ["author"], tier: "paid", cost: "included" },
        { id: "unknown-model", toolId: "unknown", capabilities: ["author"], tier: "paid" }
      ],
      profiles: [{ role: "author", requiredCapability: "author" }],
      routingPolicy: { costPreference: "no-extra-spend", allowMetered: false }
    });

    const result = routeAgent(models, usage([]), { role: "author" });

    expect(result?.modelPoolId).toBe("included-model");
    expect(result?.explanation.rejected).toContainEqual(
      expect.objectContaining({ modelPoolId: "metered-model", reason: "metered-not-allowed" })
    );
    expect(result?.explanation.rejected).toContainEqual(
      expect.objectContaining({ modelPoolId: "unknown-model", reason: "unknown-cost" })
    );
    expect(() => normalizeBundle({
      tools: [], pools: [], profiles: [],
      routingPolicy: { costPreference: "no-extra-spend", allowMetered: true }
    })).toThrow(/cannot allow metered/);
  });

  it("ranks eligible candidates by tier then pool id", () => {
    const result = routeAgent(bundle(), usage([]), { role: "author" });
    expect(result).toMatchObject({ toolId: "kilo", modelPoolId: "kilo-free", tier: "free" });
    expect(result?.explanation.candidateCount).toBeGreaterThan(0);
  });

  it("falls back past an exhausted pool to the next eligible candidate", () => {
    const exhausted = usage([
      { toolId: "kilo", modelPoolId: "kilo-free", used: 0, fetchedAt: new Date().toISOString(), source: "manual" },
      { toolId: "codex", modelPoolId: "codex-default", used: 100, fetchedAt: new Date().toISOString(), source: "harness" }
    ]);
    const result = routeAgent(bundle(), exhausted, { role: "author" });
    expect(result?.toolId).toBe("kilo");
    expect(result?.explanation.rejected.some((entry) => entry.reason === "quota-exhausted")).toBe(true);
  });

  it("skips disabled tools and unavailable capabilities", () => {
    const result = routeAgent(bundle(), usage([]), { role: "reviewer" });
    expect(result).toBeNull();
  });

  it("honors installedToolIds hard filter", () => {
    const result = routeAgent(bundle(), usage([]), {
      role: "author",
      installedToolIds: new Set(["claude"])
    });
    expect(result?.toolId).toBe("claude");
  });

  it("blocks every candidate when the runtime confirms no tool is installed", () => {
    expect(routeAgent(bundle(), usage([]), {
      role: "author",
      installedToolIds: new Set()
    })).toBeNull();
  });

  it("excludes tools with a known open authentication failure", () => {
    const models = normalizeBundle({
      tools: [
        { id: "claude", command: "claude", adapter: "claude" },
        { id: "codex", command: "codex", adapter: "codex" }
      ],
      pools: [
        { id: "claude-model", toolId: "claude", capabilities: ["author"], tier: "free" },
        { id: "codex-model", toolId: "codex", capabilities: ["author"], tier: "paid" }
      ],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });

    const result = routeAgent(models, usage([]), {
      role: "author",
      unavailableToolIds: new Set(["claude"])
    });

    expect(result?.toolId).toBe("codex");
    expect(result?.explanation.rejected).toContainEqual(
      expect.objectContaining({ toolId: "claude", reason: "authentication-failed" })
    );
  });

  it("ranks effort against the requested level and each model's supported levels", () => {
    const models = normalizeBundle({
      tools: [{ id: "codex", command: "codex", adapter: "codex", supportsEffort: true }],
      pools: [
        { id: "low-only", toolId: "codex", capabilities: ["author"], tier: "free", effortSettings: { kind: "fixed", value: "low" } },
        { id: "high-capable", toolId: "codex", capabilities: ["author"], tier: "paid", effortSettings: { kind: "configurable", levels: ["low", "high"] } }
      ],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });

    const result = routeAgent(models, usage([]), { role: "author", desiredEffort: "high" });

    expect(result).toMatchObject({ modelPoolId: "high-capable", effectiveEffort: "high" });
  });

  it("lets included-first choose a lower-cost pool outside the preferred tool", () => {
    const models = normalizeBundle({
      tools: [
        { id: "preferred", command: "preferred", adapter: "generic" },
        { id: "included", command: "included", adapter: "generic" }
      ],
      pools: [
        { id: "metered", toolId: "preferred", capabilities: ["author"], tier: "free", cost: "metered" },
        { id: "included", toolId: "included", capabilities: ["author"], tier: "paid", cost: "included" }
      ],
      profiles: [{ role: "author", requiredCapability: "author" }],
      routingPolicy: { costPreference: "included-first", allowMetered: true }
    });

    const result = routeAgent(models, usage([]), { role: "author", preferredToolId: "preferred" });

    expect(result).toMatchObject({ toolId: "included", modelPoolId: "included" });
  });

  it("returns null and a message when every candidate is exhausted", () => {
    const allOut = usage([
      { toolId: "codex", modelPoolId: "codex-default", used: 100, fetchedAt: new Date().toISOString(), source: "harness" }
    ]);
    const onlyCodex = normalizeBundle({
      tools: [{ id: "codex", command: "codex", adapter: "codex", usage: { kind: "quota", period: "weekly", limit: 100 } }],
      pools: [{ id: "codex-default", toolId: "codex", capabilities: ["author"], tier: "paid", usage: { kind: "quota", period: "weekly", limit: 100 } }],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });
    expect(routeAgent(onlyCodex, allOut, { role: "author" })).toBeNull();
    expect(formatNoRouteMessage(onlyCodex, "author")).toContain("No tool/model");
  });
});

describe("routeAgent table-driven scenarios", () => {
  const table: Array<{
    name: string;
    build: () => { bundle: AgentConfigBundle; usage: UsageSnapshots; request: RouteRequest };
    expect: (result: ReturnType<typeof routeAgent>) => void;
  }> = [
    {
      name: "excludes quota-exhausted candidates",
      build: () => ({
        bundle: bundle(),
        usage: usage([
          { toolId: "codex", used: 100, fetchedAt: new Date().toISOString(), source: "harness" }
        ]),
        request: { role: "author", preferredToolId: "codex" }
      }),
      expect: (result) => {
        expect(result?.toolId).not.toBe("codex");
        expect(result?.explanation.rejected.some((entry) => entry.toolId === "codex")).toBe(true);
      }
    },
    {
      name: "filters candidates missing required tool-use feature",
      build: () => {
        const b = normalizeBundle({
          tools: [
            { id: "grok", command: "grok", adapter: "grok", usage: { kind: "usage-only" } },
            { id: "claude", command: "claude", adapter: "claude", usage: { kind: "usage-only" } }
          ],
          pools: [
            {
              id: "grok-default",
              toolId: "grok",
              capabilities: ["author"],
              tier: "paid",
              modelArgs: ["--model", "grok-3"],
              usage: { kind: "usage-only" }
            },
            {
              id: "claude-default",
              toolId: "claude",
              capabilities: ["author"],
              tier: "paid",
              modelArgs: ["--model", "claude-sonnet-5"],
              usage: { kind: "usage-only" }
            }
          ],
          profiles: [{ role: "author", requiredCapability: "author" }]
        });
        return {
          bundle: b,
          usage: usage([]),
          request: { role: "author", requiredFeatures: ["tool-use"] }
        };
      },
      expect: (result) => {
        expect(result?.toolId).toBe("claude");
        expect(result?.explanation.rejected.some((entry) => entry.reason === "missing-feature")).toBe(true);
      }
    },
    {
      name: "treats missing usage data as full headroom",
      build: () => ({
        bundle: bundle(),
        usage: { snapshots: [], refreshedAt: new Date(0).toISOString() },
        request: { role: "author" }
      }),
      expect: (result) => {
        expect(result).not.toBeNull();
        expect(result?.explanation.rankingBasis).toMatch(/stale usage/i);
      }
    },
    {
      name: "breaks ties deterministically by pool id",
      build: () => {
        const b = normalizeBundle({
          tools: [{ id: "claude", command: "claude", adapter: "claude", usage: { kind: "usage-only" } }],
          pools: [
            {
              id: "claude-b",
              toolId: "claude",
              capabilities: ["author"],
              tier: "paid",
              modelArgs: ["--model", "claude-sonnet-5"],
              usage: { kind: "usage-only" }
            },
            {
              id: "claude-a",
              toolId: "claude",
              capabilities: ["author"],
              tier: "paid",
              modelArgs: ["--model", "claude-sonnet-4-5"],
              usage: { kind: "usage-only" }
            }
          ],
          profiles: [{ role: "author", requiredCapability: "author" }]
        });
        return { bundle: b, usage: usage([]), request: { role: "author" } };
      },
      expect: (result) => {
        expect(result?.modelPoolId).toBe("claude-a");
        const repeat = routeAgent(
          normalizeBundle({
            tools: [{ id: "claude", command: "claude", adapter: "claude", usage: { kind: "usage-only" } }],
            pools: [
              {
                id: "claude-b",
                toolId: "claude",
                capabilities: ["author"],
                tier: "paid",
                modelArgs: ["--model", "claude-sonnet-5"],
                usage: { kind: "usage-only" }
              },
              {
                id: "claude-a",
                toolId: "claude",
                capabilities: ["author"],
                tier: "paid",
                modelArgs: ["--model", "claude-sonnet-4-5"],
                usage: { kind: "usage-only" }
              }
            ],
            profiles: [{ role: "author", requiredCapability: "author" }]
          }),
          usage([]),
          { role: "author" }
        );
        expect(repeat?.modelPoolId).toBe("claude-a");
      }
    }
  ];

  for (const scenario of table) {
    it(scenario.name, () => {
      const { bundle: b, usage: u, request } = scenario.build();
      scenario.expect(routeAgent(b, u, request));
    });
  }
});

describe("explicit pin validation", () => {
  it("accepts a valid pin and rejects exhausted pins with a clear reason", () => {
    const b = bundle();
    const request: RouteRequest = { role: "author" };
    const ok = validatePinnedPool(b, usage([]), request, "claude", "claude-default");
    expect(ok.ok).toBe(true);

    const exhausted = usage([
      { toolId: "codex", used: 100, fetchedAt: new Date().toISOString(), source: "harness" }
    ]);
    const bad = validatePinnedPool(b, exhausted, request, "codex", "codex-default");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(formatPinRouteFailure("codex", "codex-default", bad)).toMatch(/cannot run/i);
    }
  });

  it("rejects pins on the wrong tool without silent identity switch", () => {
    const b = bundle();
    const bad = validatePinnedPool(b, usage([]), { role: "author" }, "codex", "claude-default");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.detail).toMatch(/no enabled copy of model "claude-sonnet-5"/);
    }
  });

  it("lets a pin follow the same model to another tool", () => {
    const b = normalizeBundle({
      tools: [
        { id: "codex", command: "codex", adapter: "codex", usage: { kind: "usage-only" } },
        { id: "opencode", command: "opencode", adapter: "opencode", usage: { kind: "usage-only" } }
      ],
      pools: [
        { id: "gpt-6-luna", toolId: "codex", capabilities: ["author"], tier: "paid", modelArgs: ["--model", "gpt-6-luna"], usage: { kind: "usage-only" } },
        { id: "opencode-gpt-6-luna", toolId: "opencode", capabilities: ["author"], tier: "paid",
          modelArgs: ["--model", "openai/gpt-6-luna"], usage: { kind: "usage-only" } }
      ],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });
    const pin = validatePinnedPool(b, usage([]), { role: "author" }, "opencode", "gpt-6-luna");
    expect(pin.ok).toBe(true);
    if (pin.ok) expect(pin.pool.id).toBe("opencode-gpt-6-luna");
    const own = validatePinnedPool(b, usage([]), { role: "author" }, "codex", "gpt-6-luna");
    expect(own.ok && own.pool.id).toBe("gpt-6-luna");
  });

  it("derives the reasoning requirement from the intelligence tier", () => {
    const tiered = (intelligence: string) => normalizeBundle({
      tools: [{ id: "codex", command: "codex", adapter: "codex", usage: { kind: "usage-only" } }],
      pools: [{ id: "m", toolId: "codex", capabilities: ["author"], tier: "paid", intelligence, usage: { kind: "usage-only" } }],
      profiles: [{ role: "author", requiredCapability: "author" }]
    });
    const request: RouteRequest = { role: "author", minimumReasoningClass: "advanced" };
    expect(routeAgent(tiered("frontier"), usage([]), request)?.modelPoolId).toBe("m");
    expect(routeAgent(tiered("advanced"), usage([]), request)?.modelPoolId).toBe("m");
    expect(routeAgent(tiered("light"), usage([]), request)).toBeNull();
  });
});

describe("pool feature support", () => {
  it("maps tool-use to streamTools adapters", () => {
    const b = bundle();
    const claudeTool = b.tools.find((tool) => tool.id === "claude")!;
    const claudePool = b.pools.find((pool) => pool.id === "claude-default")!;
    expect(poolSupportsFeature(claudeTool, claudePool, "tool-use")).toBe(true);
  });
});

describe("capacity status", () => {
  it("treats capless 'unavailable' policy as unknown with full headroom", () => {
    const status = capacityStatus({ kind: "unavailable" });
    expect(status.state).toBe("unknown");
    expect(status.remainingFraction).toBe(1);
    expect(status.limit).toBeUndefined();
  });

  it("treats usage-only policy as available regardless of spend", () => {
    const status = capacityStatus(
      { kind: "usage-only", softThresholdPercent: 80 },
      { toolId: "claude", used: 9999, fetchedAt: new Date().toISOString(), source: "harness" }
    );
    expect(status.state).toBe("available");
  });

  it("flags quota nearing and exhausted states", () => {
    const nearing = capacityStatus(
      { kind: "quota", period: "weekly", limit: 100, softThresholdPercent: 80 },
      { toolId: "codex", used: 85, fetchedAt: new Date().toISOString(), source: "harness" }
    );
    expect(nearing.state).toBe("nearing");
    const exhausted = capacityStatus(
      { kind: "quota", period: "weekly", limit: 100, softThresholdPercent: 80 },
      { toolId: "codex", used: 100, fetchedAt: new Date().toISOString(), source: "harness" }
    );
    expect(exhausted.state).toBe("exhausted");
  });
});
