import type { AgentConfigBundle, AgentToolConfig, ModelPoolConfig, RoutingProfileConfig } from "./types.ts";
import { normalizeBundle } from "./normalize.ts";

type PoolTemplate = Omit<ModelPoolConfig, "identity">;

/**
 * Built-in tool/model templates. These preserve the bespoke launch behavior of
 * Codex, Claude Code, and Grok Build that the runner adapters special-case.
 */
const CODEX_TOOL: AgentToolConfig = {
  id: "codex",
  displayName: "Codex",
  command: "codex",
  adapter: "codex",
  enabled: true,
  builtin: true,
  supportsEffort: true,
  cli: {
    outputFormat: "json",
    promptAsArg: false,
    effortConfigKey: "model_reasoning_effort",
    permissionModes: { plan: "read-only", execute: "workspace-write" }
  },
  promptTransport: "stdin",
  promptInputFormat: "text",
  fallbackCommands: [],
  versionArgs: ["--version"],
  helpArgs: [],
  capabilityFlags: {},
  streamFormat: "json-event-stream",
  eventParser: "codex",
  supportsCustomModel: true,
  resumesSessionViaCli: true,
  setup: {
    installShell: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
    loginShell: "codex login",
    docsUrl: "https://github.com/openai/codex"
  },
  usage: { kind: "usage-only", softThresholdPercent: 80 }
};

const CLAUDE_TOOL: AgentToolConfig = {
  id: "claude",
  displayName: "Claude Code",
  command: "claude",
  adapter: "claude",
  enabled: true,
  builtin: true,
  supportsEffort: true,
  cli: {
    outputFormat: "stream-json",
    promptAsArg: false,
    effortFlag: "--effort",
    permissionModes: { plan: "plan", execute: "dangerously-skip-permissions" }
  },
  promptTransport: "stdin",
  promptInputFormat: "stream-json",
  fallbackCommands: ["openclaude"],
  versionArgs: ["--version"],
  helpArgs: ["-p", "--help"],
  capabilityFlags: {
    "--include-partial-messages": "partialMessages",
    "--add-dir": "addDir"
  },
  streamFormat: "claude-stream-json",
  eventParser: "claude",
  externalMcpInjection: "claude-mcp-json",
  supportsCustomModel: true,
  resumesSessionViaCli: true,
  setup: {
    installShell: "curl -fsSL https://claude.ai/install.sh | bash",
    loginShell: "claude auth login",
    docsUrl: "https://code.claude.com/docs/en/quickstart"
  },
  usage: { kind: "usage-only", softThresholdPercent: 80 }
};

const GROK_TOOL: AgentToolConfig = {
  id: "grok",
  displayName: "Grok Build",
  command: "grok",
  adapter: "grok",
  enabled: true,
  builtin: true,
  supportsEffort: false,
  cli: {
    outputFormat: "streaming-json",
    promptAsArg: true,
    permissionModes: { plan: "plan", execute: "bypassPermissions" },
    alwaysApproveInExecute: true
  },
  promptTransport: "argv",
  maxPromptArgBytes: 30_000,
  fallbackCommands: ["agent"],
  versionArgs: ["--version"],
  helpArgs: [],
  capabilityFlags: {},
  streamFormat: "grok-streaming-json",
  eventParser: "grok",
  supportsCustomModel: true,
  resumesSessionViaCli: true,
  usage: { kind: "unavailable" }
};

const OPENCODE_TOOL: AgentToolConfig = {
  id: "opencode",
  displayName: "OpenCode",
  command: "opencode",
  adapter: "opencode",
  enabled: true,
  builtin: true,
  supportsEffort: true,
  cli: {
    outputFormat: "json",
    promptAsArg: true,
    effortFlag: "--variant",
    permissionModes: { plan: "plan", execute: "dangerously-skip-permissions" }
  },
  promptTransport: "stdin",
  promptInputFormat: "text",
  fallbackCommands: ["opencode-cli"],
  versionArgs: ["--version"],
  helpArgs: [],
  capabilityFlags: {},
  streamFormat: "json-event-stream",
  eventParser: "opencode",
  externalMcpInjection: "opencode-env-content",
  supportsCustomModel: true,
  resumesSessionViaCli: true,
  usage: { kind: "unavailable" }
};

const PI_TOOL: AgentToolConfig = {
  id: "pi",
  displayName: "Pi",
  command: "pi",
  adapter: "pi",
  enabled: true,
  builtin: true,
  supportsEffort: true,
  cli: { outputFormat: "json", effortFlag: "--thinking" },
  promptTransport: "stdin",
  promptInputFormat: "text",
  fallbackCommands: [],
  versionArgs: ["--version"],
  helpArgs: ["--offline", "--no-extensions", "--no-mcp", "--no-approve", "--help"],
  capabilityFlags: {
    "--tools": "piTools", "--no-extensions": "piNoExtensions",
    "--no-mcp": "piNoMcp", "--no-approve": "piNoApprove"
  },
  streamFormat: "json-event-stream",
  eventParser: "pi",
  supportsCustomModel: true,
  resumesSessionViaCli: true,
  usage: { kind: "unavailable" }
};

const CODEX_POOL: PoolTemplate = {
  id: "codex-default",
  toolId: "codex",
  displayName: "Codex (default)",
  modelArgs: [],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  tier: "paid",
  usage: { kind: "usage-only", softThresholdPercent: 80 },
  usageSource: "codex-app-server",
  enabled: true,
  builtin: true
};

// Classes follow the provider's model family labels. Default pools intentionally
// remain unknown because their selected model is not identifiable.
const CLAUDE_MODELS: Array<[string, string]> = [
  ["Fable", "claude-fable-5"],
  ["Opus 4.8", "claude-opus-4-8"],
  ["Sonnet 5", "claude-sonnet-5"],
  ["Sonnet 4.5", "claude-sonnet-4-5"],
  ["Haiku 4.5", "claude-haiku-4-5-20251001"]
];
const CLAUDE_POOLS: PoolTemplate[] = CLAUDE_MODELS.map(([displayName, modelId]) => ({
  id: modelId,
  toolId: "claude",
  displayName,
  modelArgs: ["--model", modelId],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  features: ["large-context"],
  effortSettings: { kind: "configurable" },
  tier: "paid",
  usage: { kind: "usage-only", softThresholdPercent: 80 },
  usageSource: "claude-oauth",
  enabled: true,
  builtin: true
}));

const GROK_MODELS: Array<[string, string]> = [
  ["Grok Build 0.1", "grok-build-0.1"],
  ["Composer 2.5", "grok-composer-2.5"],
  ["Grok 4.5", "grok-4.5"]
];
const GROK_POOLS: PoolTemplate[] = GROK_MODELS.map(([displayName, modelId]) => ({
  id: modelId,
  toolId: "grok",
  displayName,
  modelArgs: ["--model", modelId],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  features: ["large-context"],
  tier: "paid",
  usage: { kind: "unavailable" },
  usageSource: "none",
  enabled: true,
  builtin: true
}));

const OPENCODE_POOL: PoolTemplate = {
  id: "opencode-default",
  toolId: "opencode",
  displayName: "OpenCode (default)",
  modelArgs: [],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  tier: "paid",
  usage: { kind: "unavailable" },
  usageSource: "none",
  enabled: true,
  builtin: true
};

const DEFAULT_PROFILES: RoutingProfileConfig[] = [
  { role: "author", requiredCapability: "author" },
  { role: "reviewer", requiredCapability: "reviewer" }
];

const KIRO_TOOL: AgentToolConfig = {
  id: "kiro",
  displayName: "Kiro CLI",
  command: "kiro-cli",
  adapter: "acp",
  enabled: true,
  builtin: true,
  supportsEffort: false,
  // ACP is JSON-RPC over stdio (not flag-driven); live capabilities are filled
  // from the adapter defaults in normalize.ts.
  cli: {},
  promptTransport: "stdin",
  promptInputFormat: "text",
  fallbackCommands: [],
  versionArgs: ["--version"],
  helpArgs: [],
  capabilityFlags: {},
  streamFormat: "acp-json-rpc",
  eventParser: "acp",
  externalMcpInjection: "acp-merge",
  supportsCustomModel: false,
  resumesSessionViaCli: true,
  usage: { kind: "unavailable" }
};

const KIRO_MODELS: Array<[string, string]> = [
  ["Fable", "claude-fable-5"],
  ["Opus 4.8", "claude-opus-4-8"],
  ["Sonnet 5", "claude-sonnet-5"],
  ["Sonnet 4.5", "claude-sonnet-4-5"],
  ["Haiku 4.5", "claude-haiku-4-5-20251001"]
];
const KIRO_POOLS: PoolTemplate[] = KIRO_MODELS.map(([displayName, modelId]) => ({
  id: `kiro-${modelId}`,
  toolId: "kiro",
  displayName,
  modelArgs: ["--model", modelId],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  features: ["large-context"],
  effortSettings: { kind: "unknown" },
  tier: "paid",
  usage: { kind: "unavailable" },
  usageSource: "none",
  enabled: true,
  builtin: true
}));

// "Default" pools pass no --model, so the tool runs with whatever model it is
// currently configured against (codex config.toml, claude/z.ai settings, etc.).
// This is the safe default; the named pools below only apply when explicitly pinned.
const CLAUDE_DEFAULT_POOL: PoolTemplate = {
  id: "claude-default",
  toolId: "claude",
  displayName: "Claude (default)",
  modelArgs: [],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  tier: "paid",
  usage: { kind: "usage-only", softThresholdPercent: 80 },
  usageSource: "claude-oauth",
  enabled: true,
  builtin: true
};

const GROK_DEFAULT_POOL: PoolTemplate = {
  id: "grok-default",
  toolId: "grok",
  displayName: "Grok (default)",
  modelArgs: [],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  tier: "paid",
  usage: { kind: "unavailable" },
  usageSource: "none",
  enabled: true,
  builtin: true
};

const KIRO_DEFAULT_POOL: PoolTemplate = {
  id: "kiro-default",
  toolId: "kiro",
  displayName: "Kiro (default)",
  modelArgs: [],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  tier: "paid",
  usage: { kind: "unavailable" },
  usageSource: "none",
  enabled: true,
  builtin: true
};

const CURSOR_TOOL: AgentToolConfig = {
  id: "cursor",
  displayName: "Cursor CLI",
  // Prefer cursor-agent: plain `agent` often collides with other CLIs (e.g. Grok).
  command: "cursor-agent",
  adapter: "acp",
  enabled: true,
  builtin: true,
  supportsEffort: false,
  // ACP over stdio (`cursor-agent acp`); live capabilities come from adapter defaults.
  cli: {},
  promptTransport: "stdin",
  promptInputFormat: "text",
  fallbackCommands: ["cursor-cli"],
  versionArgs: ["--version"],
  helpArgs: ["--help"],
  capabilityFlags: {},
  streamFormat: "acp-json-rpc",
  eventParser: "acp",
  externalMcpInjection: "acp-merge",
  supportsCustomModel: true,
  resumesSessionViaCli: true,
  setup: {
    installShell: "curl https://cursor.com/install -fsS | bash",
    loginShell: "cursor-agent login",
    docsUrl: "https://cursor.com/docs/cli/installation"
  },
  usage: { kind: "unavailable" }
};

const CURSOR_DEFAULT_POOL: PoolTemplate = {
  id: "cursor-default",
  toolId: "cursor",
  displayName: "Cursor (default)",
  modelArgs: [],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  tier: "paid",
  usage: { kind: "unavailable" },
  usageSource: "none",
  enabled: true,
  builtin: true
};

/** Curated defaults; full account list comes from Discover (`cursor-agent --list-models`). */
const CURSOR_MODELS: Array<[string, string]> = [
  ["Auto", "auto"],
  ["Composer 2.5", "composer-2.5"],
  ["Composer 2.5 Fast", "composer-2.5-fast"],
  ["Opus 4.8", "claude-opus-4-8-high"],
  ["Sonnet 5", "claude-sonnet-5-high"],
  ["GPT-5.5", "gpt-5.5-medium"]
];
const CURSOR_POOLS: PoolTemplate[] = CURSOR_MODELS.map(([displayName, modelId]) => ({
  id: `cursor-${modelId}`,
  toolId: "cursor",
  displayName,
  modelArgs: ["--model", modelId],
  modelEnv: {},
  capabilities: ["author", "reviewer", "code", "plan", "review"],
  features: ["large-context"],
  tier: "paid",
  usage: { kind: "unavailable" },
  usageSource: "none",
  // Only Auto is on by default; Discover adds the rest disabled.
  enabled: modelId === "auto",
  builtin: true
}));

const FREEHAND_TOOL: AgentToolConfig = {
  id: "freehand",
  displayName: "FreeHand",
  command: "freehand",
  adapter: "acp",
  enabled: false,
  builtin: true,
  supportsEffort: false,
  cli: { nativeSandbox: false, permissionRequests: false },
  versionArgs: ["--version"],
  streamFormat: "acp-json-rpc",
  eventParser: "acp",
  externalMcpInjection: "acp-merge",
  resumesSessionViaCli: true,
  setup: {
    installShell: "uv tool install --python 3.12 'freehand-ai[copilot]'",
    loginShell: "freehand login chatgpt --default",
    docsUrl: "https://github.com/microsoft/FreeHand#install"
  },
  usage: { kind: "unavailable" }
};

const FREEHAND_POOL: PoolTemplate = {
  id: "freehand-default",
  toolId: "freehand",
  displayName: "FreeHand (default)",
  modelArgs: [],
  modelEnv: {},
  capabilities: ["author", "code"],
  tier: "paid",
  usage: { kind: "unavailable" },
  usageSource: "none",
  enabled: true,
  builtin: true
};

export function builtinAgentConfigBundle(): AgentConfigBundle {
  return normalizeBundle({
    tools: [CODEX_TOOL, CLAUDE_TOOL, GROK_TOOL, OPENCODE_TOOL, KIRO_TOOL, CURSOR_TOOL, FREEHAND_TOOL, PI_TOOL],
    pools: [
      CODEX_POOL,
      CLAUDE_DEFAULT_POOL,
      ...CLAUDE_POOLS,
      GROK_DEFAULT_POOL,
      ...GROK_POOLS,
      OPENCODE_POOL,
      KIRO_DEFAULT_POOL,
      ...KIRO_POOLS,
      CURSOR_DEFAULT_POOL,
      ...CURSOR_POOLS,
      FREEHAND_POOL,
      { ...OPENCODE_POOL, id: "pi-default", toolId: "pi", displayName: "Pi (default)" }
    ],
    profiles: DEFAULT_PROFILES
  });
}
