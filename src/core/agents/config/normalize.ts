import { withProfile } from "./profile.ts";
import { asRecord } from "../../infra/record.ts";
import { CAPABILITY_KEYS, capabilitiesForAdapter } from "./capabilities.ts";
import type { CapabilityFeature } from "../capability-profiles/types.ts";
import {
  finalizePoolIdentity,
  normalizeModelPoolIdentity
} from "./model-identity.ts";
import type {
  AgentCliConfig,
  AgentConfigBundle,
  AgentToolConfig,
  AgentToolSetup,
  ExternalMcpInjection,
  ModelCostClass,
  ModelEffortSettings,
  ModelPoolConfig,
  ModelTier,
  PromptInputFormat,
  PromptTransport,
  QuotaPeriod,
  ReasoningClass,
  RoutingPolicyConfig,
  RoutingProfileConfig,
  RunnerAdapter,
  UsagePolicy,
  UsagePolicyKind,
  UsageSource
} from "./types.ts";
import { isEffortLevel } from "../../types.ts";

const VALID_ADAPTERS = new Set<RunnerAdapter>(["codex", "claude", "grok", "opencode", "acp", "generic"]);
const VALID_PROMPT_TRANSPORTS = new Set<PromptTransport>(["stdin", "argv", "file"]);
const VALID_PROMPT_INPUT_FORMATS = new Set<PromptInputFormat>(["text", "stream-json"]);
const VALID_EXTERNAL_MCP_INJECTIONS = new Set(["claude-mcp-json", "acp-merge", "opencode-env-content"]);
const VALID_USAGE_KINDS = new Set<UsagePolicyKind>(["quota", "usage-only", "unavailable"]);
const VALID_USAGE_SOURCES = new Set<UsageSource>(["codex-app-server", "claude-oauth", "none"]);
const VALID_PERIODS = new Set<QuotaPeriod>(["daily", "weekly", "monthly"]);
const VALID_TIERS = new Set<ModelTier>(["free", "paid"]);
const VALID_REASONING_CLASSES = new Set<ReasoningClass>(["standard", "advanced"]);
const VALID_COST_CLASSES = new Set<ModelCostClass>(["free", "included", "metered", "unknown"]);
const VALID_FEATURES = new Set<CapabilityFeature>(["vision", "tool-use", "large-context", "custom-provider"]);

const DEFAULT_SOFT_THRESHOLD = 80;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => str(entry)).filter((entry): entry is string => Boolean(entry));
}

function identifier(value: unknown, label: string): string {
  const id = str(value);
  if (!id) throw new Error(`${label} is required.`);
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
    throw new Error(`${label} "${id}" must be alphanumeric with . _ - separators.`);
  }
  return id;
}

export function normalizeUsagePolicy(raw: unknown, label: string): UsagePolicy {
  const record = asRecord(raw, `${label} usage`, { orNull: true });
  if (!record) return { kind: "usage-only", softThresholdPercent: DEFAULT_SOFT_THRESHOLD };

  const kind = (str(record["kind"]) ?? "usage-only") as UsagePolicyKind;
  if (!VALID_USAGE_KINDS.has(kind)) {
    throw new Error(`${label} usage.kind must be quota, usage-only, or unavailable.`);
  }

  if (kind === "unavailable") {
    return { kind: "unavailable" };
  }

  const used = record["used"] === undefined ? undefined : Number(record["used"]);
  if (used !== undefined && (!Number.isFinite(used) || used < 0)) {
    throw new Error(`${label} usage.used must be a non-negative number.`);
  }

  const softRaw = Number(record["softThresholdPercent"] ?? DEFAULT_SOFT_THRESHOLD);
  if (!Number.isFinite(softRaw) || softRaw < 50 || softRaw > 99) {
    throw new Error(`${label} usage.softThresholdPercent must be between 50 and 99.`);
  }
  const softThresholdPercent = Math.floor(softRaw);

  if (kind === "usage-only") {
    return { kind, softThresholdPercent, ...(used !== undefined ? { used } : {}) };
  }

  // kind === "quota"
  const period = (str(record["period"]) ?? "weekly") as QuotaPeriod;
  if (!VALID_PERIODS.has(period)) {
    throw new Error(`${label} usage.period must be daily, weekly, or monthly.`);
  }
  const limit = record["limit"] === undefined ? undefined : Number(record["limit"]);
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
    throw new Error(`${label} usage.limit must be a positive number when kind is quota.`);
  }
  return { kind, period, limit, softThresholdPercent, ...(used !== undefined ? { used } : {}) };
}

function normalizeFeatures(value: unknown, label: string): CapabilityFeature[] | undefined {
  const features = stringArray(value);
  if (!features.length) return undefined;
  for (const feature of features) {
    if (!VALID_FEATURES.has(feature as CapabilityFeature)) {
      throw new Error(`${label} has invalid feature "${feature}".`);
    }
  }
  return features as CapabilityFeature[];
}

function normalizeCliConfig(raw: unknown): AgentCliConfig {
  const record = asRecord(raw, "cli", { orNull: true });
  if (!record) return {};
  const config: AgentCliConfig = {
    promptAsArg: record["promptAsArg"] === true,
    alwaysApproveInExecute: record["alwaysApproveInExecute"] === true
  };
  const outputFormat = str(record["outputFormat"]);
  if (outputFormat) config.outputFormat = outputFormat;
  const effortFlag = str(record["effortFlag"]);
  if (effortFlag) config.effortFlag = effortFlag;
  const effortConfigKey = str(record["effortConfigKey"]);
  if (effortConfigKey) config.effortConfigKey = effortConfigKey;
  const modes = asRecord(record["permissionModes"], "cli.permissionModes", { orNull: true });
  if (modes) {
    const plan = str(modes["plan"]);
    const execute = str(modes["execute"]);
    if (plan || execute) {
      config.permissionModes = {
        ...(plan !== undefined ? { plan } : {}),
        ...(execute !== undefined ? { execute } : {})
      };
    }
  }
  for (const key of CAPABILITY_KEYS) {
    if (typeof record[key] === "boolean") config[key] = record[key] as boolean;
  }
  return config;
}

function stringRecord(raw: unknown, label: string): Record<string, string> {
  const record = asRecord(raw, label, { orNull: true });
  if (!record) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    const v = str(value);
    if (v) out[key] = v;
  }
  return out;
}

function normalizeAuthProbe(raw: unknown, label: string): AgentToolConfig["authProbe"] {
  const record = asRecord(raw, `${label} authProbe`, { orNull: true });
  if (!record) return undefined;
  if (!Array.isArray(record["args"])) throw new Error(`${label} authProbe.args must be an array of strings.`);
  const args = stringArray(record["args"]);
  if (args.length === 0) throw new Error(`${label} authProbe.args must not be empty.`);
  const timeoutRaw = record["timeoutMs"] === undefined ? undefined : Number(record["timeoutMs"]);
  if (timeoutRaw !== undefined && (!Number.isFinite(timeoutRaw) || timeoutRaw <= 0)) {
    throw new Error(`${label} authProbe.timeoutMs must be a positive number.`);
  }
  return { args, ...(timeoutRaw !== undefined ? { timeoutMs: Math.floor(timeoutRaw) } : {}) };
}

function normalizeSetup(raw: unknown, label: string): AgentToolSetup | undefined {
  const record = asRecord(raw, `${label} setup`, { orNull: true });
  if (!record) return undefined;
  const installShell = str(record["installShell"]);
  const loginShell = str(record["loginShell"]);
  const docsUrl = str(record["docsUrl"]);
  if (!installShell && !loginShell && !docsUrl) return undefined;
  return {
    ...(installShell !== undefined ? { installShell } : {}),
    ...(loginShell !== undefined ? { loginShell } : {}),
    ...(docsUrl !== undefined ? { docsUrl } : {})
  };
}

function commandString(value: unknown, label: string): string {
  const command = str(value);
  if (!command) throw new Error(`${label} is required.`);
  return command;
}

/** Fill any absent live-capability flags from the adapter's defaults. */
function withCapabilityDefaults(adapter: RunnerAdapter, cli: AgentCliConfig): AgentCliConfig {
  const defaults = capabilitiesForAdapter(adapter);
  const result: AgentCliConfig = { ...cli };
  for (const key of CAPABILITY_KEYS) {
    if (result[key] === undefined) result[key] = defaults[key];
  }
  return result;
}

export function normalizeTool(raw: unknown): AgentToolConfig {
  const record = asRecord(raw, "tool")!;
  const id = identifier(record["id"], "tool.id");
  const label = `tool "${id}"`;
  const adapter = (str(record["adapter"]) ?? "generic") as RunnerAdapter;
  if (!VALID_ADAPTERS.has(adapter)) {
    throw new Error(`tool "${id}" adapter must be codex, claude, grok, opencode, acp, or generic.`);
  }
  const supportsEffort = record["supportsEffort"] === true;
  const commandTemplate = stringArray(record["commandTemplate"]);
  const readOnlyCommandTemplate = stringArray(record["readOnlyCommandTemplate"]);
  const authProbe = normalizeAuthProbe(record["authProbe"], label);
  const setup = normalizeSetup(record["setup"], label);
  const transport = (str(record["promptTransport"]) ??
    (record["cli"] && asRecord(record["cli"], "cli", { orNull: true })?.["promptAsArg"] === true ? "argv" : "stdin")) as PromptTransport;
  if (!VALID_PROMPT_TRANSPORTS.has(transport)) {
    throw new Error(`${label} promptTransport must be stdin, argv, or file.`);
  }
  const inputFormat = str(record["promptInputFormat"]) as PromptInputFormat | undefined;
  if (inputFormat && !VALID_PROMPT_INPUT_FORMATS.has(inputFormat)) {
    throw new Error(`${label} promptInputFormat must be text or stream-json.`);
  }
  const maxPromptArgBytes =
    record["maxPromptArgBytes"] === undefined ? undefined : Number(record["maxPromptArgBytes"]);
  if (maxPromptArgBytes !== undefined && (!Number.isFinite(maxPromptArgBytes) || maxPromptArgBytes <= 0)) {
    throw new Error(`${label} maxPromptArgBytes must be a positive number.`);
  }
  const inactivityTimeoutMs =
    record["inactivityTimeoutMs"] === undefined ? undefined : Number(record["inactivityTimeoutMs"]);
  if (
    inactivityTimeoutMs !== undefined &&
    (!Number.isFinite(inactivityTimeoutMs) || inactivityTimeoutMs < 0 || !Number.isInteger(inactivityTimeoutMs))
  ) {
    throw new Error(`${label} inactivityTimeoutMs must be a non-negative integer.`);
  }
  const externalMcpInjectionRaw = str(record["externalMcpInjection"]);
  let externalMcpInjection: ExternalMcpInjection | undefined;
  if (externalMcpInjectionRaw && VALID_EXTERNAL_MCP_INJECTIONS.has(externalMcpInjectionRaw)) {
    externalMcpInjection = externalMcpInjectionRaw as ExternalMcpInjection;
  }
  if (externalMcpInjectionRaw && !externalMcpInjection) {
    throw new Error(`${label} externalMcpInjection is invalid.`);
  }
  const streamFormat = str(record["streamFormat"]);
  const eventParser = str(record["eventParser"]);
  return {
    id,
    displayName: str(record["displayName"]) ?? id,
    command: commandString(record["command"] ?? id, `tool "${id}" command`),
    adapter,
    enabled: record["enabled"] === undefined ? true : Boolean(record["enabled"]),
    builtin: record["builtin"] === true,
    supportsEffort,
    cli: withCapabilityDefaults(adapter, normalizeCliConfig(record["cli"])),
    usage: normalizeUsagePolicy(record["usage"], `tool "${id}"`),
    ...(commandTemplate.length ? { commandTemplate } : {}),
    ...(readOnlyCommandTemplate.length ? { readOnlyCommandTemplate } : {}),
    promptTransport: transport,
    ...(inputFormat !== undefined ? { promptInputFormat: inputFormat } : {}),
    ...(maxPromptArgBytes !== undefined ? { maxPromptArgBytes: Math.floor(maxPromptArgBytes) } : {}),
    fallbackCommands: stringArray(record["fallbackCommands"]),
    versionArgs: stringArray(record["versionArgs"]),
    helpArgs: stringArray(record["helpArgs"]),
    capabilityFlags: stringRecord(record["capabilityFlags"], `${label} capabilityFlags`),
    ...(authProbe !== undefined ? { authProbe } : {}),
    ...(setup !== undefined ? { setup } : {}),
    ...(streamFormat !== undefined ? { streamFormat } : {}),
    ...(eventParser !== undefined ? { eventParser } : {}),
    ...(externalMcpInjection !== undefined ? { externalMcpInjection } : {}),
    supportsCustomModel: record["supportsCustomModel"] === undefined ? true : Boolean(record["supportsCustomModel"]),
    ...(inactivityTimeoutMs !== undefined ? { inactivityTimeoutMs } : {}),
    resumesSessionViaCli: record["resumesSessionViaCli"] === true
  };
}

function normalizeModelEnv(raw: unknown, label: string): Record<string, string> {
  const record = asRecord(raw, `${label} modelEnv`, { orNull: true });
  if (!record) return {};
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    const v = str(value);
    if (v) env[key] = v;
  }
  return env;
}

export function normalizeModelPool(raw: unknown): ModelPoolConfig {
  const record = asRecord(raw, "modelPool")!;
  const id = identifier(record["id"], "modelPool.id");
  const toolId = identifier(record["toolId"], `modelPool "${id}" toolId`);
  const tier = (str(record["tier"]) ?? "paid") as ModelTier;
  if (!VALID_TIERS.has(tier)) {
    throw new Error(`modelPool "${id}" tier must be free or paid.`);
  }
  const usageSource = (str(record["usageSource"]) ?? "none") as UsageSource;
  if (!VALID_USAGE_SOURCES.has(usageSource)) {
    throw new Error(`modelPool "${id}" usageSource must be codex-app-server, claude-oauth, or none.`);
  }
  const modelArgs = stringArray(record["modelArgs"]);
  const modelEnv = normalizeModelEnv(record["modelEnv"], `modelPool "${id}"`);
  const identity = normalizeModelPoolIdentity(record["identity"], toolId, modelArgs, modelEnv, `modelPool "${id}"`);
  const features = normalizeFeatures(record["features"], `modelPool "${id}"`);
  const reasoningClassRaw = str(record["reasoningClass"]);
  if (reasoningClassRaw && !VALID_REASONING_CLASSES.has(reasoningClassRaw as ReasoningClass)) {
    throw new Error(`modelPool "${id}" reasoningClass must be standard or advanced.`);
  }
  const intelligence = record["intelligence"];
  const rates = record["rates"] as ModelPoolConfig["rates"];
  if (rates !== undefined && (!rates || typeof rates !== "object" ||
      [rates.input, rates.output, rates.cached ?? 0, rates.write ?? 0].some(n => !Number.isFinite(n) || n < 0))) {
    throw new Error("Model rates must be nonnegative USD amounts per million tokens.");
  }
  const costRaw = str(record["cost"]);
  if (costRaw && !VALID_COST_CLASSES.has(costRaw as ModelCostClass)) {
    throw new Error(`modelPool "${id}" cost must be free, included, metered, or unknown.`);
  }
  const effortSettings = normalizeEffortSettings(record["effortSettings"], `modelPool "${id}"`);
  return withProfile({
    ...(str(record["quotaGroup"]) ? { quotaGroup: str(record["quotaGroup"])! } : {}),
    id,
    toolId,
    displayName: str(record["displayName"]) ?? id,
    modelArgs,
    modelEnv,
    capabilities: stringArray(record["capabilities"]),
    tier,
    usage: normalizeUsagePolicy(record["usage"], `modelPool "${id}"`),
    usageSource,
    enabled: record["enabled"] === undefined ? true : Boolean(record["enabled"]),
    builtin: record["builtin"] === true,
    identity,
    ...(features ? { features } : {}),
    ...(reasoningClassRaw ? { reasoningClass: reasoningClassRaw as ReasoningClass } : {}),
    ...(rates ? { rates } : {}),
    ...(intelligence === "light" || intelligence === "standard" || intelligence === "advanced" || intelligence === "frontier"
      ? { intelligence } : {}),
    ...(costRaw ? { cost: costRaw as ModelCostClass } : {}),
    ...(effortSettings ? { effortSettings } : {})
  }, record["profile"]);
}

function normalizeEffortSettings(raw: unknown, label: string): ModelEffortSettings | undefined {
  if (raw === undefined) return undefined;
  const record = asRecord(raw, `${label} effortSettings`)!;
  const kind = str(record["kind"]);
  if (kind === "configurable") {
    const rawLevels = record["levels"];
    if (rawLevels === undefined) return { kind };
    if (!Array.isArray(rawLevels) || rawLevels.length === 0 || !rawLevels.every(isEffortLevel)) {
      throw new Error(`${label} effortSettings.levels must be a non-empty list of valid effort levels.`);
    }
    const levels = [...new Set(rawLevels)];
    return { kind, levels };
  }
  if (kind === "unknown") return { kind };
  if (kind === "fixed" && isEffortLevel(record["value"])) return { kind, value: record["value"] };
  throw new Error(`${label} effortSettings must be configurable, fixed with a valid value, or unknown.`);
}

function normalizeRoutingPolicy(raw: unknown): RoutingPolicyConfig | undefined {
  if (raw === undefined) return undefined;
  const record = asRecord(raw, "routingPolicy")!;
  const costPreference = str(record["costPreference"]);
  if (costPreference !== "included-first" && costPreference !== "no-extra-spend" && costPreference !== "balanced") {
    throw new Error("routingPolicy costPreference must be included-first, no-extra-spend, or balanced.");
  }
  if (record["allowMetered"] !== undefined && typeof record["allowMetered"] !== "boolean") {
    throw new Error("routingPolicy allowMetered must be a boolean.");
  }
  if (costPreference === "no-extra-spend" && record["allowMetered"] === true) {
    throw new Error("routingPolicy no-extra-spend cannot allow metered models.");
  }
  return { costPreference, allowMetered: record["allowMetered"] === true };
}

export function normalizeRoutingProfile(raw: unknown): RoutingProfileConfig {
  const record = asRecord(raw, "routingProfile")!;
  const role = identifier(record["role"], "routingProfile.role");
  const requiredCapability = str(record["requiredCapability"]);
  const preferToolIds = stringArray(record["preferToolIds"]);
  return {
    role,
    ...(requiredCapability !== undefined ? { requiredCapability } : {}),
    ...(preferToolIds.length ? { preferToolIds } : {})
  };
}

/** Validate cross-references and uniqueness across the whole bundle. */
export function normalizeBundle(raw: {
  tools?: unknown;
  pools?: unknown;
  profiles?: unknown;
  routingPolicy?: unknown;
}): AgentConfigBundle {
  const tools = (Array.isArray(raw.tools) ? raw.tools : []).map(normalizeTool);
  const pools = (Array.isArray(raw.pools) ? raw.pools : []).map(normalizeModelPool);
  const profiles = (Array.isArray(raw.profiles) ? raw.profiles : []).map(normalizeRoutingProfile);

  assertUnique(tools.map((tool) => tool.id), "tool id");
  assertUnique(pools.map((pool) => pool.id), "model pool id");
  assertUnique(profiles.map((profile) => profile.role), "routing profile role");

  const toolIds = new Set(tools.map((tool) => tool.id));
  const toolsById = new Map(tools.map((tool) => [tool.id, tool]));
  const finalizedPools: ModelPoolConfig[] = [];
  for (const pool of pools) {
    if (!toolIds.has(pool.toolId)) {
      throw new Error(`model pool "${pool.id}" references unknown tool "${pool.toolId}".`);
    }
    const tool = toolsById.get(pool.toolId)!;
    const finalized = finalizePoolIdentity(tool, pool);
    finalizedPools.push(finalized);
  }
  const routingPolicy = normalizeRoutingPolicy(raw.routingPolicy);
  return { tools, pools: finalizedPools, profiles, ...(routingPolicy ? { routingPolicy } : {}) };
}

function assertUnique(values: string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new Error(`Duplicate ${label} "${value}".`);
    seen.add(value);
  }
}
