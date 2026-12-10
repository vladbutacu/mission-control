import { classifyConfiguredModels } from "../catalog-assessment.ts";
import path from "node:path";

import { readJsonFile, updateJsonFile, writeJsonFile } from "../../infra/fs.ts";
import { ensureHarnessRepository } from "../../bootstrap/repository.ts";
import { normalizeBundle } from "./normalize.ts";
import { builtinAgentConfigBundle } from "./templates.ts";
import type {
  AgentConfigBundle,
  AgentToolConfig,
  ModelPoolConfig,
  RoutingProfileConfig,
  RoutingPolicyConfig,
  ToolId
} from "./types.ts";

function configPath(root: string): string {
  return path.join(root, "data", "state", "agent-config.json");
}

/**
 * Load the agent config bundle. On first run (no file), seed the built-in
 * templates merged with any legacy agent-policies.json limits, then persist.
 * On subsequent runs, merge any newly-added built-in tools/pools that are
 * missing from the stored config.
 */
export async function loadAgentConfig(root: string): Promise<AgentConfigBundle> {
  await ensureHarnessRepository(root);
  const stored = await readJsonFile<Partial<AgentConfigBundle> | null>(root, configPath(root), null);
  if (!stored || !Array.isArray(stored.tools) || stored.tools.length === 0) {
    const seeded = normalizeBundle(builtinAgentConfigBundle());
    await writeJsonFile(root, configPath(root), seeded);
    return seeded;
  }
  const retired = stored.tools.some((tool) => tool.id === "mission-control" && tool.adapter === ("native" as string));
  if (retired) {
    return updateJsonFile(root, configPath(root), builtinAgentConfigBundle(), (current) => {
      const hasRetired = current.tools.some((tool) => tool.id === "mission-control" && tool.adapter === ("native" as string));
      const tools = hasRetired ? current.tools.filter((tool) => tool.id !== "mission-control") : current.tools;
      const savedPools = Array.isArray(current.pools) ? current.pools : [];
      const pools = hasRetired ? savedPools.filter((pool) => pool.toolId !== "mission-control") : savedPools;
      return mergeBuiltins(normalizeBundle({ ...current, tools, pools }));
    });
  }
  const bundle = normalizeBundle(stored);
  const merged = mergeBuiltins(bundle);
  if (merged !== bundle) {
    await writeJsonFile(root, configPath(root), merged);
  }
  return merged;
}

function mergeBuiltins(current: AgentConfigBundle): AgentConfigBundle {
  const builtins = builtinAgentConfigBundle();
  let changed = false;

  const tools = [...current.tools];
  const toolById = new Map(tools.map((tool, index) => [tool.id, { tool, index }]));
  for (const builtin of builtins.tools) {
    const existing = toolById.get(builtin.id);
    if (!existing) {
      tools.push({ ...builtin });
      changed = true;
    } else if (existing.tool.builtin) {
      const next: AgentToolConfig = {
        ...existing.tool,
        usage: builtin.usage,
        command: builtin.command,
        fallbackCommands: builtin.fallbackCommands ?? [],
        ...(builtin.setup !== undefined ? { setup: builtin.setup } : {})
      };
      if (
        JSON.stringify(next.usage) !== JSON.stringify(existing.tool.usage) ||
        next.command !== existing.tool.command ||
        JSON.stringify(next.fallbackCommands) !== JSON.stringify(existing.tool.fallbackCommands) ||
        JSON.stringify(next.setup) !== JSON.stringify(existing.tool.setup)
      ) {
        tools[existing.index] = next;
        changed = true;
      }
    }
  }

  const pools = [...current.pools];
  const poolById = new Map(pools.map((pool, index) => [pool.id, { pool, index }]));
  for (const builtin of builtins.pools) {
    const existing = poolById.get(builtin.id);
    if (!existing) {
      pools.push({ ...builtin });
      changed = true;
    } else if (existing.pool.builtin) {
      const next = {
        ...existing.pool,
        usage: builtin.usage,
        usageSource: builtin.usageSource,
        ...(existing.pool.reasoningClass ?? builtin.reasoningClass
          ? { reasoningClass: existing.pool.reasoningClass ?? builtin.reasoningClass }
          : {}),
        ...(existing.pool.effortSettings ?? builtin.effortSettings
          ? { effortSettings: existing.pool.effortSettings ?? builtin.effortSettings }
          : {}),
        ...(existing.pool.cost ?? builtin.cost
          ? { cost: existing.pool.cost ?? builtin.cost }
          : {})
      };
      if (
        JSON.stringify(next.usage) !== JSON.stringify(existing.pool.usage) ||
        next.usageSource !== existing.pool.usageSource ||
        next.reasoningClass !== existing.pool.reasoningClass ||
        JSON.stringify(next.effortSettings) !== JSON.stringify(existing.pool.effortSettings) ||
        next.cost !== existing.pool.cost
      ) {
        pools[existing.index] = next;
        changed = true;
      }
    }
  }

  if (!changed) return current;
  return normalizeBundle({ ...current, tools, pools });
}

async function mutate(
  root: string,
  mutator: (bundle: AgentConfigBundle) => AgentConfigBundle
): Promise<AgentConfigBundle> {
  await ensureHarnessRepository(root);
  // Ensure the file exists (seeds on first run) so updateJsonFile has a baseline.
  await loadAgentConfig(root);
  return updateJsonFile<AgentConfigBundle>(root, 
    configPath(root),
    builtinAgentConfigBundle(),
    (current) => normalizeBundle(mutator(normalizeBundle(current)))
  );
}

export async function saveAgentConfig(root: string, bundle: AgentConfigBundle): Promise<AgentConfigBundle> {
  const normalized = normalizeBundle(bundle);
  await ensureHarnessRepository(root);
  await writeJsonFile(root, configPath(root), normalized);
  return normalized;
}

export async function upsertTool(root: string, tool: AgentToolConfig): Promise<AgentConfigBundle> {
  return mutate(root, (bundle) => ({
    ...bundle,
    tools: replaceById(bundle.tools, tool, (entry) => entry.id)
  }));
}

export async function removeTool(root: string, toolId: ToolId): Promise<AgentConfigBundle> {
  return mutate(root, (bundle) => {
    const tool = bundle.tools.find((entry) => entry.id === toolId);
    if (tool?.builtin) throw new Error(`Cannot delete built-in tool "${toolId}".`);
    return {
      ...bundle,
      tools: bundle.tools.filter((entry) => entry.id !== toolId),
      pools: bundle.pools.filter((entry) => entry.toolId !== toolId)
    };
  });
}

export async function assessEnabledPools(root: string, config: AgentConfigBundle, ids: Set<string>) {
  const candidates = config.pools.filter(p => ids.has(p.id) && config.tools.some(t => t.enabled && t.id === p.toolId));
  const updates = await classifyConfiguredModels(root, candidates);
  if (!updates.length) return config;
  return mutate(root, bundle => ({ ...bundle, pools: bundle.pools.map(pool => {
    const update = updates.find(u => u.id === pool.id);
    const original = candidates.find(p => p.id === pool.id);
    return update && JSON.stringify(original) === JSON.stringify(pool) ? update : pool;
  }) }));
}

export async function upsertModelPool(root: string, pool: ModelPoolConfig): Promise<AgentConfigBundle> {
  return mutate(root, (bundle) => {
    const prior = bundle.pools.find(p => p.id === pool.id);
    if (prior && prior.toolId !== pool.toolId) throw new Error("Model pool id belongs to another tool.");
    return { ...bundle, pools: replaceById(bundle.pools, pool, (entry) => entry.id) };
  });
}

/** Enable or disable every model pool for a tool (bulk Settings action). */
export async function setToolPoolsEnabled(
  root: string,
  toolId: ToolId,
  enabled: boolean
): Promise<AgentConfigBundle> {
  return mutate(root, (bundle) => ({
    ...bundle,
    pools: bundle.pools.map((pool) => (pool.toolId === toolId ? { ...pool, enabled } : pool))
  }));
}

export async function removeModelPool(root: string, poolId: string): Promise<AgentConfigBundle> {
  return mutate(root, (bundle) => {
    const pool = bundle.pools.find((entry) => entry.id === poolId);
    if (pool?.builtin) throw new Error(`Cannot delete built-in model pool "${poolId}".`);
    return { ...bundle, pools: bundle.pools.filter((entry) => entry.id !== poolId) };
  });
}

export async function upsertRoutingProfile(
  root: string,
  profile: RoutingProfileConfig
): Promise<AgentConfigBundle> {
  return mutate(root, (bundle) => ({
    ...bundle,
    profiles: replaceById(bundle.profiles, profile, (entry) => entry.role)
  }));
}

export async function saveRoutingPolicy(
  root: string,
  routingPolicy: RoutingPolicyConfig
): Promise<AgentConfigBundle> {
  return mutate(root, (bundle) => ({ ...bundle, routingPolicy }));
}

function replaceById<T>(list: T[], next: T, key: (entry: T) => string): T[] {
  const id = key(next);
  const index = list.findIndex((entry) => key(entry) === id);
  if (index === -1) return [...list, next];
  const copy = [...list];
  copy[index] = next;
  return copy;
}
