import { AI_OPERATIONS, defaultJobTier, parseAiPreference, parseAiTier } from "../../core/agents/config/preferences.ts";
import { loadAgentConfig } from "../../core/agents/config/store.ts";
import { changeHarnessSettings } from "../../core/settings.ts";
import { loadWorkflow, stepSupportsEffort } from "../../core/workflows/index.ts";

const AUTONOMY_KEY = /^autonomy:[\w.-]+(?::[\w.-]+)?$/;

/** Move a job to the other tier. Saving the tier the code already gives the job removes the entry. */
export async function saveJobTier(root: string, key: string, body: unknown) {
  if (!Object.hasOwn(AI_OPERATIONS, key) && !AUTONOMY_KEY.test(key)) throw new Error("Unknown AI operation.");
  const tier = parseAiTier((body as { tier?: unknown } | null)?.tier);
  return changeHarnessSettings(root, (settings) => {
    const tiers = { ...settings.aiJobTiers };
    if (tier === defaultJobTier(key)) delete tiers[key];
    else tiers[key] = tier;
    const { aiJobTiers: _old, ...rest } = settings;
    return { ...rest, ...(Object.keys(tiers).length ? { aiJobTiers: tiers } : {}) };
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
    const preferences = { ...settings.aiPreferences };
    if (!workflow && Object.keys(preference).length > 0) {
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
    if (Object.keys(preference).length > 0) preferences[key] = preference;
    else delete preferences[key];
    return { ...settings, aiPreferences: preferences };
  });
}
