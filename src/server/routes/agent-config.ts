import { Router } from "express";

import { ensureHarnessRepository } from "../../core/bootstrap/repository.ts";
import {
  loadAgentConfig,
  removeModelPool,
  removeTool,
  saveRoutingPolicy,
  setToolPoolsEnabled,
  upsertModelPool,
  assessEnabledPools,
  upsertRoutingProfile,
  upsertTool
} from "../../core/agents/config/store.ts";
import {
  normalizeModelPool,
  normalizeRoutingProfile,
  normalizeTool
} from "../../core/agents/config/normalize.ts";
import { loadUsageSnapshots } from "../../core/agents/config/usage-store.ts";
import { refreshUsageSnapshots } from "../../core/agents/config/usage-refresh.ts";
import {
  observeProviderCondition,
  resolveProviderCondition,
  resolveProviderConditionsForTool
} from "../../core/agents/provider-conditions.ts";
import { discoverAllExtensions, discoverExtensionsForTool } from "../../core/agents/extensions/discover.ts";
import {
  extensionIdForInstalledPlugin,
  installMarketplacePlugin,
  parsePluginSource
} from "../../core/agents/extensions/install.ts";
import { loadMergedExtensions } from "../../core/agents/extensions/launch.ts";
import {
  loadExtensionRegistry,
  removeExtension,
  replaceDiscoveredExtensions,
  upsertExtension
} from "../../core/agents/extensions/store.ts";
import { mergeRegistryWithDiscovery } from "../../core/agents/extensions/resolve.ts";
import { normalizeExtension } from "../../core/agents/extensions/normalize.ts";
import {
  clearAgentRuntimeProbeCache,
  probeAgentRuntime
} from "../../core/agents/runtime/probe.ts";
import type { AgentToolConfig } from "../../core/agents/config/types.ts";
import {
  defaultUsageProviderDeps,
  mapCodexModels,
  type UsageProviderDeps
} from "../../core/agents/config/usage-providers.ts";
import { cursorPoolIdForModel, fetchCursorModels } from "../../core/agents/config/models-discover-cursor.ts";
import { resolveRuntimeCommand } from "../../core/agents/runtime/launch.ts";
import { mountDetectedRoute } from "./agent-config-detected.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";

const CODEX_REASONING_CLASSES = new Map<string, "standard" | "advanced">([
  ["gpt-6.2-astra", "advanced"], ["gpt-6.2-sol", "standard"], ["gpt-6-luna", "standard"]
]);

export type ToolRuntimeDiagnostic = {
  available: boolean;
  command: string;
  capabilities: Record<string, boolean>;
  diagnostics: Array<{ code: string; message: string }>;
};

async function probeTools(
  tools: AgentToolConfig[],
  cwd: string,
  force: boolean,
  root: string
): Promise<Record<string, ToolRuntimeDiagnostic>> {
  return Object.fromEntries(
    await Promise.all(
      tools.map(async (tool) => {
        const probe = await probeAgentRuntime(tool, { cwd, force });
        if (force && !tool.enabled) {
          await resolveProviderConditionsForTool(root, tool.id);
        } else if (force) {
          const evidenceAt = new Date().toISOString();
          const missing = probe.diagnostics.some((diagnostic) => diagnostic.code === "AGENT_COMMAND_NOT_FOUND");
          if (missing) {
            await observeProviderCondition(root, {
              scope: { kind: "tool", toolId: tool.id },
              reason: "missing-executable",
              evidenceAt,
              severity: "critical",
              summary: `${tool.displayName} could not be found on PATH.`,
              affectedStages: [],
              suggestedAction: { kind: "probe-tool", label: "Retry tool probe" }
            });
          } else if (probe.available) {
            await resolveProviderCondition(root, { kind: "tool", toolId: tool.id }, "missing-executable", evidenceAt);
          }
        }
        return [
          tool.id,
          {
            available: probe.available,
            command: probe.command,
            capabilities: probe.capabilities,
            diagnostics: probe.diagnostics
          }
        ] as const;
      })
    )
  );
}

export function createAgentConfigRouter(options: ServerOptions): Router {
  const router = Router();

  // In tests, don't spawn real provider processes or hit the network.
  const noopUsageDeps: UsageProviderDeps = {
    fetchCodexRateLimits: async () => null,
    fetchCodexModels: async () => null,
    readClaudeOAuthToken: async () => null,
    fetchClaudeUsage: async () => ({})
  };
  const usageDeps = options.usageProviderDeps ?? (options.testMode ? noopUsageDeps : defaultUsageProviderDeps);

  mountDetectedRoute(router, options, usageDeps);

  router.get(
    "/agent-config",
    asyncRoute(async (_req, res) => {
      await ensureHarnessRepository(options.root);
      const [config, usage] = await Promise.all([
        loadAgentConfig(options.root),
        loadUsageSnapshots(options.root)
      ]);
      const runtimeDiagnostics = options.testMode
        ? {}
        : await probeTools(config.tools, options.root, false, options.root);
      res.json({ config, usage, runtimeDiagnostics });
    })
  );

  /** Re-probe one or all tools (clears cache) for Settings Rescan / post-install. */
  router.post(
    "/agent-config/probe",
    asyncRoute(async (req, res) => {
      await ensureHarnessRepository(options.root);
      const config = await loadAgentConfig(options.root);
      const toolId =
        typeof (req.body as { toolId?: unknown })?.toolId === "string"
          ? String((req.body as { toolId: string }).toolId).trim()
          : "";
      if (toolId) {
        const tool = config.tools.find((entry) => entry.id === toolId);
        if (!tool) {
          res.status(404).json({ error: `Unknown tool: ${toolId}` });
          return;
        }
        clearAgentRuntimeProbeCache(toolId);
        const runtimeDiagnostics = await probeTools([tool], options.root, true, options.root);
        res.json({ runtimeDiagnostics });
        return;
      }
      clearAgentRuntimeProbeCache();
      const runtimeDiagnostics = await probeTools(config.tools, options.root, true, options.root);
      res.json({ runtimeDiagnostics });
    })
  );

  router.put(
    "/agent-config/tools",
    asyncRoute(async (req, res) => {
      const config = await upsertTool(options.root, normalizeTool(req.body));
      res.json({ config });
    })
  );

  router.post(
    "/agent-config/tools/:id/enabled",
    asyncRoute(async (req, res) => {
      const toolId = param(req.params["id"], "id");
      const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
      if (typeof enabled !== "boolean") {
        res.status(400).json({ error: "enabled must be a boolean." });
        return;
      }
      const config = await loadAgentConfig(options.root);
      const tool = config.tools.find((entry) => entry.id === toolId);
      if (!tool) {
        res.status(404).json({ error: `Unknown tool "${toolId}".` });
        return;
      }
      const updated = await upsertTool(options.root, { ...tool, enabled });
      if (!enabled) await resolveProviderConditionsForTool(options.root, toolId);
      res.json({ config: updated });
    })
  );

  router.delete(
    "/agent-config/tools/:id",
    asyncRoute(async (req, res) => {
      const config = await removeTool(options.root, param(req.params["id"], "id"));
      res.json({ config });
    })
  );

  router.put(
    "/agent-config/pools",
    asyncRoute(async (req, res) => {
      const pool = normalizeModelPool(req.body);
      let config = await upsertModelPool(options.root, pool);
      if (!options.testMode) config = await assessEnabledPools(options.root, config, new Set([pool.id]));
      res.json({ config });
    })
  );

  router.delete(
    "/agent-config/pools/:id",
    asyncRoute(async (req, res) => {
      const config = await removeModelPool(options.root, param(req.params["id"], "id"));
      res.json({ config });
    })
  );

  router.post(
    "/agent-config/pools/bulk-enabled",
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { toolId?: unknown; enabled?: unknown };
      const toolId = typeof body.toolId === "string" ? body.toolId.trim() : "";
      if (!toolId) {
        res.status(400).json({ error: "toolId is required." });
        return;
      }
      if (typeof body.enabled !== "boolean") {
        res.status(400).json({ error: "enabled must be a boolean." });
        return;
      }
      const config = await loadAgentConfig(options.root);
      if (!config.tools.some((tool) => tool.id === toolId)) {
        res.status(404).json({ error: `Unknown tool "${toolId}".` });
        return;
      }
      let updated = await setToolPoolsEnabled(options.root, toolId, body.enabled);
      if (body.enabled && !options.testMode) updated = await assessEnabledPools(options.root, updated,
        new Set(config.pools.filter(p => p.toolId === toolId && !p.enabled).map(p => p.id)));
      res.json({ config: updated });
    })
  );

  router.post(
    "/agent-config/models/discover",
    asyncRoute(async (req, res) => {
      const toolId = param((req.body as { toolId?: string }).toolId, "toolId");
      const config = await loadAgentConfig(options.root);
      const tool = config.tools.find((t) => t.id === toolId);
      if (!tool) {
        res.status(404).json({ error: `Unknown tool "${toolId}".` });
        return;
      }
      if (tool.id !== "codex" && tool.id !== "cursor") {
        res
          .status(400)
          .json({ error: `Model discovery is not supported for "${toolId}". Add models manually.` });
        return;
      }
      try {
        const models =
          tool.id === "codex"
            ? mapCodexModels(await usageDeps.fetchCodexModels(tool.command, options.root))
            : await (async () => {
                const resolved = resolveRuntimeCommand(tool, options.root);
                if (!resolved.command) {
                  throw new Error(resolved.message ?? `Command not found: ${tool.command}`);
                }
                return fetchCursorModels(resolved.command, options.root);
              })();
        let bundle = config;
        let discovered = 0;
        const changed = new Set<string>();
        for (const model of models) {
          const defaultId = tool.id === "codex" ? model.id : cursorPoolIdForModel(model.id);
          const collision = bundle.pools.some(pool => pool.id === defaultId && pool.toolId !== toolId);
          const poolId = collision ? toolId + "-" + defaultId : defaultId;
          const existing = bundle.pools.find((pool) => pool.id === poolId);
          const reasoningClass = existing?.reasoningClass ?? (tool.id === "codex" ? CODEX_REASONING_CLASSES.get(model.id) : undefined);
          // Keep curated builtins (display name / features) when rediscovering.
          if (existing?.builtin) {
            discovered += 1;
            continue;
          }
          const refreshed = model.description && model.description !== existing?.profile?.detected?.description;
          if (!existing || refreshed) changed.add(poolId);
          bundle = await upsertModelPool(options.root, {
            id: poolId,
            toolId,
            displayName: existing?.displayName ?? model.displayName,
            modelArgs: existing?.modelArgs ?? ["--model", model.id],
            modelEnv: existing?.modelEnv ?? {},
            capabilities: existing?.capabilities ?? ["author", "reviewer", "code", "plan", "review"],
            ...(existing?.features ? { features: existing.features } : { features: ["large-context"] }),
            ...(reasoningClass ? { reasoningClass } : {}),
            effortSettings: existing?.effortSettings ?? (model.effortLevels
              ? { kind: "configurable", levels: model.effortLevels } : { kind: "unknown" }),
            ...(existing?.quotaGroup ? { quotaGroup: existing.quotaGroup } : {}),
            profile: { ...existing?.profile, version: 1, detected: {
              ...(refreshed ? {} : existing?.profile?.detected), ...(model.description ? { description: model.description } : {})
            } },
            ...(existing?.rates ? { rates: existing.rates } : {}),
            ...(existing?.intelligence ? { intelligence: existing.intelligence } : {}),
            ...(existing?.cost ? { cost: existing.cost } : {}),
            tier: existing?.tier ?? "paid",
            usage: existing?.usage ?? (tool.id === "codex" ? { kind: "usage-only" } : { kind: "unavailable" }),
            usageSource: existing?.usageSource ?? (tool.id === "codex" ? "codex-app-server" : "none"),
            // Cursor lists can be huge — leave new rows off so operators opt in.
            enabled: existing?.enabled ?? tool.id !== "cursor",
            builtin: false
          });
          discovered += 1;
        }
        if (!options.testMode) bundle = await assessEnabledPools(options.root, bundle, changed);
        res.json({ config: bundle, discovered });
      } catch (err) {
        res
          .status(500)
          .json({ error: err instanceof Error ? err.message : "Model discovery failed." });
      }
    })
  );

  router.put(
    "/agent-config/profiles",
    asyncRoute(async (req, res) => {
      const config = await upsertRoutingProfile(options.root, normalizeRoutingProfile(req.body));
      res.json({ config });
    })
  );

  router.put(
    "/agent-config/routing-policy",
    asyncRoute(async (req, res) => {
      const config = await saveRoutingPolicy(options.root, req.body);
      res.json({ config });
    })
  );

  router.post(
    "/agent-config/usage/refresh",
    asyncRoute(async (_req, res) => {
      const usage = await refreshUsageSnapshots(options.root, usageDeps);
      res.json({ usage });
    })
  );

  router.get(
    "/agent-config/extensions",
    asyncRoute(async (_req, res) => {
      const [registry, config] = await Promise.all([
        loadExtensionRegistry(options.root),
        loadAgentConfig(options.root)
      ]);
      const merged = await Promise.all(
        config.tools
          .filter((tool) => tool.enabled)
          .map(async (tool) => ({
            toolId: tool.id,
            extensions: await loadMergedExtensions(options.root, tool.id)
          }))
      );
      res.json({ registry, tools: merged });
    })
  );

  router.post(
    "/agent-config/extensions/discover",
    asyncRoute(async (_req, res) => {
      const config = await loadAgentConfig(options.root);
      const results = options.testMode
        ? []
        : await discoverAllExtensions(config.tools);
      const discovered = results.flatMap((result) =>
        mergeRegistryWithDiscovery([], result.discovered).map((entry) => ({
          ...entry,
          toolId: result.toolId
        }))
      );
      const registry = await replaceDiscoveredExtensions(
        options.root,
        discovered,
        new Date().toISOString()
      );
      res.json({ registry, results });
    })
  );

  router.put(
    "/agent-config/extensions",
    asyncRoute(async (req, res) => {
      const registry = await upsertExtension(options.root, normalizeExtension(req.body));
      res.json({ registry });
    })
  );

  router.post(
    "/agent-config/extensions/install",
    asyncRoute(async (req, res) => {
      const body = req.body as {
        toolId?: string;
        source?: string;
        marketplace?: string;
        marketplaceSource?: string;
        confirmed?: boolean;
      };
      if (!body.confirmed) {
        res.status(400).json({ error: "Operator confirmation is required to install plugins." });
        return;
      }
      if (!body.toolId || !body.source?.trim()) {
        res.status(400).json({ error: "toolId and source are required." });
        return;
      }

      let installResult;
      if (options.testMode) {
        const parsed = parsePluginSource(body.source, body.marketplace);
        installResult = {
          command: "test-mode",
          stdout: "",
          plugin: parsed.plugin,
          marketplace: parsed.marketplace,
          selector: parsed.selector
        };
      } else {
        installResult = await installMarketplacePlugin(options.root, {
          toolId: body.toolId,
          source: body.source,
          ...(body.marketplace ? { marketplace: body.marketplace } : {}),
          ...(body.marketplaceSource ? { marketplaceSource: body.marketplaceSource } : {})
        });
      }

      const config = await loadAgentConfig(options.root);
      const tool = config.tools.find((entry) => entry.id === body.toolId);
      if (!tool) {
        res.status(400).json({ error: `Unknown tool "${body.toolId}".` });
        return;
      }

      const discovery = options.testMode
        ? { discovered: [], errors: [] as string[] }
        : await discoverExtensionsForTool(tool);
      const installedId = extensionIdForInstalledPlugin(body.toolId, installResult.selector);
      const discovered = mergeRegistryWithDiscovery([], discovery.discovered);
      if (!discovered.some((entry) => entry.id === installedId)) {
        discovered.push({
          id: installedId,
          toolId: body.toolId,
          kind: "plugin",
          displayName: installResult.plugin,
          source: installResult.selector,
          detectedFrom: "manual",
          defaultEnabled: false
        });
      }

      const registry = await replaceDiscoveredExtensions(
        options.root,
        discovered.map((entry) => ({
          ...entry,
          toolId: body.toolId as typeof entry.toolId
        })),
        new Date().toISOString()
      );

      res.json({ install: installResult, registry, discovery });
    })
  );

  router.delete(
    "/agent-config/extensions/:id",
    asyncRoute(async (req, res) => {
      const registry = await removeExtension(options.root, param(req.params["id"], "id"));
      res.json({ registry });
    })
  );

  return router;
}
