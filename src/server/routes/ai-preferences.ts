import {
  AI_OPERATIONS, defaultJobTier, parseAiPreference, parseAiTier, type AiPreference, type AiTier
} from "../../core/agents/config/preferences.ts";
import { loadAgentConfig } from "../../core/agents/config/store.ts";
import { changeHarnessSettings, type HarnessSettings } from "../../core/settings.ts";
import { loadWorkflow, stepSupportsEffort } from "../../core/workflows/index.ts";

const AUTONOMY_KEY = /^autonomy:[\w.-]+(?::[\w.-]+)?$/;

type Config = Awaited<ReturnType<typeof loadAgentConfig>>;

/** Throws unless `preference` fits `key`: tool enabled, effort supported, model enabled, of that tool, able to author. */
function checkPreference(settings: HarnessSettings, config: Config, key: string, preference: AiPreference): void {
  if (Object.keys(preference).length === 0) return;
  if (key === "default" && preference.toolId) throw new Error("Set the default tool in Default agent.");
  const toolId = preference.toolId ?? settings.defaultAgent;
  const tool = config.tools.find((entry) => entry.id === toolId && entry.enabled);
  if (!tool) throw new Error(`Tool "${toolId}" is unknown or disabled.`);
  if (preference.effort && !tool.supportsEffort) throw new Error(`Tool "${toolId}" does not support reasoning effort.`);
  if (preference.modelPoolId) {
    const pool = config.pools.find((entry) => entry.id === preference.modelPoolId);
    if (!pool?.enabled || pool.toolId !== toolId ||
        (key !== "default" && key !== "terminal" && !pool.capabilities.includes("author"))) {
      throw new Error(`Choose an enabled model compatible with "${toolId}" for this operation.`);
    }
  }
}

function withPreference(settings: HarnessSettings, key: string, preference: AiPreference): HarnessSettings {
  const preferences = { ...settings.aiPreferences };
  if (Object.keys(preference).length > 0) preferences[key] = preference;
  else delete preferences[key];
  return { ...settings, aiPreferences: preferences };
}

function withTier(settings: HarnessSettings, key: string, tier: AiTier): HarnessSettings {
  const tiers = { ...settings.aiJobTiers };
  if (tier === defaultJobTier(key)) delete tiers[key];
  else tiers[key] = tier;
  const { aiJobTiers: _old, ...rest } = settings;
  return { ...rest, ...(Object.keys(tiers).length ? { aiJobTiers: tiers } : {}) };
}

/**
 * Save one job's own setting and its tier in a single write, so a failure leaves both as they were.
 * Body: `{ tier, preference? }`. Without `preference` only the tier changes. Saving the tier the job
 * has by default removes the tier entry.
 */
export async function saveJobTier(root: string, key: string, body: unknown) {
  if (!Object.hasOwn(AI_OPERATIONS, key) && !AUTONOMY_KEY.test(key)) throw new Error("Unknown AI operation.");
  const { tier: rawTier, preference: rawPreference } = (body ?? {}) as { tier?: unknown; preference?: unknown };
  const tier = parseAiTier(rawTier);
  const preference = rawPreference === undefined ? undefined : parseAiPreference(rawPreference);
  const config = await loadAgentConfig(root);
  return changeHarnessSettings(root, (settings) => {
    // The tier is the one the job will have after this write; a model is checked against the same settings.
    if (preference) checkPreference(settings, config, key, preference);
    const next = preference ? withPreference(settings, key, preference) : settings;
    return withTier(next, key, tier);
  });
}

export async function saveAiPreference(root: string, key: string, body: unknown) {
  const preference = parseAiPreference(body);
  const workflow = /^workflow:([^:]+):([^:]+)$/.exec(key);
  if (workflow) {
    const definition = await loadWorkflow(root, workflow[1]!);
    if (!stepSupportsEffort(definition, workflow[2]!) || preference.toolId || preference.modelPoolId) {
      throw new Error("This workflow setting accepts only effort for an AI step.");
    }
  } else if (key !== "default" && key !== "light" && !Object.hasOwn(AI_OPERATIONS, key) && !AUTONOMY_KEY.test(key)) {
    throw new Error("Unknown AI operation.");
  }
  const config = await loadAgentConfig(root);

  return changeHarnessSettings(root, (settings) => {
    if (!workflow) checkPreference(settings, config, key, preference);
    return withPreference(settings, key, preference);
  });
}
