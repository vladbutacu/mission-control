import type { AgentSummary } from "@ui/app/types.js";
import type { AgentConfigBundle, AgentToolConfig, ModelPoolConfig } from "@harness/core/agents/config/types.ts";
import type { UsageSnapshots } from "@harness/core/agents/config/usage.ts";
import type { ExtensionRegistry } from "@harness/core/agents/extensions/types.ts";

const cli = {
  promptAsArg: false,
  outputFormat: "json",
  streamOutput: true,
  streamTools: true,
  midTurnInput: false,
  sessionResume: true,
  permissionRequests: false,
  nativeSandbox: true,
  rawTerminalFallback: true
} as const;

function tool(id: string, displayName: string, adapter: AgentToolConfig["adapter"]): AgentToolConfig {
  return {
    id,
    displayName,
    command: id,
    adapter,
    enabled: true,
    builtin: true,
    supportsEffort: true,
    cli: { ...cli },
    usage: { kind: "usage-only", softThresholdPercent: 80 },
    promptTransport: "stdin",
    promptInputFormat: "text",
    fallbackCommands: [],
    versionArgs: ["--version"],
    helpArgs: [],
    capabilityFlags: {},
    streamFormat: "json-event-stream",
    supportsCustomModel: true,
    resumesSessionViaCli: true
  };
}

function pool(id: string, toolId: string, displayName: string, model: string, provider: "anthropic" | "openai" | "unknown"): ModelPoolConfig {
  return {
    id,
    toolId,
    displayName,
    modelArgs: ["--model", model],
    modelEnv: {},
    capabilities: ["author", "reviewer", "code", "plan", "review"],
    tier: "paid",
    usage: { kind: "usage-only", softThresholdPercent: 80 },
    usageSource: "none",
    enabled: true,
    builtin: true,
    identity: { provider, configuredModel: model, verificationState: "unknown" }
  };
}

export const DEMO_AGENTS: AgentSummary[] = [
  { id: "claude", displayName: "Claude", supportsEffort: true },
  { id: "codex", displayName: "Codex", supportsEffort: true },
  { id: "kiro", displayName: "Kiro", supportsEffort: true }
];

export const DEMO_AGENT_CONFIG: AgentConfigBundle = {
  tools: [tool("claude", "Claude", "claude"), tool("codex", "Codex", "codex"), tool("kiro", "Kiro", "acp")],
  pools: [
    pool("claude-sonnet", "claude", "Claude Sonnet", "sonnet", "anthropic"),
    pool("codex-code", "codex", "Codex Code", "code-1", "openai"),
    pool("kiro-auto", "kiro", "Kiro Auto", "auto", "unknown")
  ],
  profiles: [
    { role: "author", requiredCapability: "author" },
    { role: "reviewer", requiredCapability: "reviewer" }
  ],
  routingPolicy: { costPreference: "included-first", allowMetered: false }
};

export function demoUsage(now: number): UsageSnapshots {
  const fetchedAt = new Date(now).toISOString();
  return {
    refreshedAt: fetchedAt,
    snapshots: [
      { toolId: "claude", used: 0, usedPercent: 38, windowMinutes: 300, windowLabel: "5h", fetchedAt, source: "cli" },
      { toolId: "codex", used: 0, usedPercent: 12, windowMinutes: 10080, windowLabel: "weekly", fetchedAt, source: "cli" }
    ]
  };
}

export const DEMO_EXTENSIONS: ExtensionRegistry = { extensions: [] };
