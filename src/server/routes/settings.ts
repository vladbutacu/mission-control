import { agentKitInstallation, isAgentKitSkill } from "../../core/catalog/agentkit.ts";
import path from "node:path";
import { Router } from "express";

import {
  adoptAmbiguousLegacyOverride,
  clearStageAgentOverride,
  isRegisteredModelPool,
  setStageAgentOverride,
  unregisteredModelPoolMessage
} from "../../core/agents/stage-agents.ts";
import {
  adoptAmbiguousLegacyModelPoolOverride,
  clearStageModelPoolOverride,
  setStageModelPoolOverride
} from "../../core/agents/stage-model-pools.ts";
import { loadAgentConfig } from "../../core/agents/config/store.ts";
import { loadHarnessSettings, updateHarnessSettings, type HarnessSettings } from "../../core/settings.ts";
import { completeTargets } from "../../core/paths/targets.ts";
import { containedPath } from "../../core/paths/contained.ts";
import { DEFAULT_WORKFLOW_ID } from "../../core/workflows/index.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";
import { saveAiPreference, saveJobTier } from "./ai-preferences.ts";
import { createRouteRateLimiter } from "../rate-limit.ts";
import { inspectMacMenu, changeMacMenu, changeMenuShortcut } from "../macos-menu-settings.ts";
import { isShortcutChange } from "../../shared/macos-menu-shortcuts.ts";
import { registerStateRoutes } from "./state.ts";
import { emitStateChange } from "../../core/infra/state-bus.ts";

export function createSettingsRouter(options: ServerOptions): Router {
  const router = Router();
  const kernelLimiter = createRouteRateLimiter(60);

  registerStateRoutes(router, options);

  const macContext = { root: options.root, packageRoot: options.packageRoot };
  router.get("/settings/macos", asyncRoute(async (_req, res) => {
    res.set("Cache-Control", "no-store").json(await inspectMacMenu(macContext));
  }));
  router.post("/settings/macos", asyncRoute(async (req, res) => {
    const action: unknown = req.body?.action;
    if (action === "shortcut") {
      if (!isShortcutChange(req.body)) {
        res.status(400).json({ error: "Invalid shortcut." });
        return;
      }
      res.set("Cache-Control", "no-store").json(await changeMenuShortcut(macContext, req.body));
      return;
    }
    if (action !== "enable" && action !== "disable" && action !== "start") {
      res.status(400).json({ error: "Unknown macOS menu action." });
      return;
    }
    res.set("Cache-Control", "no-store").json(await changeMacMenu(macContext, action));
  }));

  router.post(
    "/settings/stage-agents/:stage",
    asyncRoute(async (req, res) => {
      const stage = param(req.params["stage"], "stage");
      const body = req.body as { agent?: string; workflowId?: string };
      const workflowId = body.workflowId ?? "code-feature";
      const agent = body.agent;
      const config = await loadAgentConfig(options.root);
      if (!agent || !config.tools.some((tool) => tool.id === agent)) {
        res.status(400).json({ error: "agent must be a configured tool id." });
        return;
      }
      const updated = await setStageAgentOverride(options.root, stage, agent, workflowId);
      res.json(updated);
    })
  );

  router.delete(
    "/settings/stage-agents/:stage",
    asyncRoute(async (req, res) => {
      const stage = param(req.params["stage"], "stage");
      const workflowId =
        typeof req.query["workflowId"] === "string" ? req.query["workflowId"] : DEFAULT_WORKFLOW_ID;
      res.json(await clearStageAgentOverride(options.root, stage, workflowId));
    })
  );

  router.post(
    "/settings/stage-agents/:stage/adopt-legacy",
    asyncRoute(async (req, res) => {
      const stage = param(req.params["stage"], "stage");
      const workflowId = (req.body as { workflowId?: string }).workflowId;
      if (!workflowId) {
        res.status(400).json({ error: "workflowId is required." });
        return;
      }
      const updated = await adoptAmbiguousLegacyOverride(options.root, stage, workflowId);
      res.json(updated);
    })
  );

  router.post(
    "/settings/stage-model-pools/:stage",
    asyncRoute(async (req, res) => {
      const stage = param(req.params["stage"], "stage");
      const body = req.body as { poolId?: string; workflowId?: string };
      const workflowId = body.workflowId ?? "code-feature";
      const poolId = body.poolId;
      if (!poolId || !(await isRegisteredModelPool(options.root, poolId))) {
        res.status(400).json({
          error: poolId ? unregisteredModelPoolMessage(poolId) : "poolId must be a configured model pool id."
        });
        return;
      }
      const updated = await setStageModelPoolOverride(options.root, stage, poolId, workflowId);
      res.json(updated);
    })
  );

  router.delete(
    "/settings/stage-model-pools/:stage",
    asyncRoute(async (req, res) => {
      const stage = param(req.params["stage"], "stage");
      const workflowId =
        typeof req.query["workflowId"] === "string" ? req.query["workflowId"] : "code-feature";
      const updated = await clearStageModelPoolOverride(options.root, stage, workflowId);
      res.json(updated);
    })
  );

  router.post(
    "/settings/stage-model-pools/:stage/adopt-legacy",
    asyncRoute(async (req, res) => {
      const stage = param(req.params["stage"], "stage");
      const workflowId = (req.body as { workflowId?: string }).workflowId;
      if (!workflowId) {
        res.status(400).json({ error: "workflowId is required." });
        return;
      }
      res.json(await adoptAmbiguousLegacyModelPoolOverride(options.root, stage, workflowId));
    })
  );

  router.put(
    "/settings/ai/:key",
    asyncRoute(async (req, res) => {
      res.json(await saveAiPreference(options.root, param(req.params["key"], "key"), req.body));
    })
  );

  router.put(
    "/settings/ai-tier/:key",
    asyncRoute(async (req, res) => {
      res.json(await saveJobTier(options.root, param(req.params["key"], "key"), req.body));
    })
  );

  router.patch(
    "/settings",
    asyncRoute(async (req, res) => {
      const { aiPreferences: _aiPreferences, aiJobTiers: _aiJobTiers, ...body } = req.body as Partial<HarnessSettings>;
      if (body.defaultAgent !== undefined) {
        const config = await loadAgentConfig(options.root);
        if (!config.tools.some((tool) => tool.id === body.defaultAgent)) {
          res.status(400).json({ error: "defaultAgent must be a configured tool id." });
          return;
        }
      }
      if (body.theme !== undefined && !["dark", "light"].includes(body.theme)) {
        res.status(400).json({ error: "theme must be dark or light." });
        return;
      }
      if (body.projectsRoot !== undefined && typeof body.projectsRoot !== "string") {
        res.status(400).json({ error: "projectsRoot must be a string path." });
        return;
      }
      if (body.activityThresholds !== undefined) {
        const staleMs = Number(body.activityThresholds.staleMs);
        const longRunMs = Number(body.activityThresholds.longRunMs);
        if (!Number.isFinite(staleMs) || staleMs < 30_000 || !Number.isFinite(longRunMs) || longRunMs < 60_000) {
          res.status(400).json({ error: "activityThresholds must include staleMs (>=30s) and longRunMs (>=60s)." });
          return;
        }
      }
      const settings = await updateHarnessSettings(options.root, body);
      emitStateChange(["settings"]);
      res.json(settings);
    })
  );

  router.get(
    "/targets/complete",
    asyncRoute(async (req, res) => {
      const prefix = typeof req.query["prefix"] === "string" ? req.query["prefix"] : "";
      const settings = await loadHarnessSettings(options.root);
      res.json(
        await completeTargets(prefix, {
          homeRoot: options.homeRoot ?? settings.projectsRoot ?? process.env["HOME"],
          harnessRoot: options.root
        })
      );
    })
  );

  router.get(
    "/skills",
    asyncRoute(async (req, res) => {
      const { listKernelSectionNames, listSkillsWithCategories, searchSkillText } = await import(
        "../../core/catalog/skills-catalog.ts"
      );
      const q = typeof req.query["q"] === "string" ? req.query["q"].slice(0, 200) : "";
      const [skills, kernelSections, textMatches, plugin] = await Promise.all([
        listSkillsWithCategories(options.root),
        listKernelSectionNames(options.root),
        q.trim() ? searchSkillText(options.root, q) : Promise.resolve(undefined),
        agentKitInstallation(options.root)
      ]);
      res.json({ skills, kernelSections, agentKitVersion: plugin?.version ?? null, ...(textMatches ? { textMatches } : {}) });
    })
  );

  router.post(
    "/skills",
    asyncRoute(async (req, res) => {
      const { createSkill } = await import("../../core/catalog/skills-catalog.ts");
      const { resolveSkillCategory } = await import("../../core/catalog/skill-categories.ts");
      const body = req.body as { name?: unknown; description?: unknown; category?: unknown; content?: unknown };
      if (typeof body.name !== "string" || typeof body.description !== "string" || typeof body.content !== "string") {
        res.status(400).json({ error: "name, description and content must be strings." });
        return;
      }
      if (!body.description.trim()) {
        res.status(400).json({ error: "Description is required." });
        return;
      }
      const category =
        typeof body.category === "string" && body.category
          ? resolveSkillCategory(body.name, body.category).id
          : undefined;
      try {
        const created = await createSkill(options.root, {
          name: body.name,
          description: body.description,
          ...(category ? { category } : {}),
          body: body.content
        });
        res.status(201).json(created);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not create the skill.";
        if (message === "Invalid skill name.") {
          res.status(400).json({ error: "Use lower-case letters, digits and dashes, starting with a letter." });
          return;
        }
        if (message === "Skill exists.") {
          res.status(409).json({ error: `A skill named "${body.name}" already exists.` });
          return;
        }
        throw error;
      }
    })
  );

  router.get(
    "/skills/:name",
    asyncRoute(async (req, res) => {
      const { readSkill, skillView } = await import("../../core/catalog/skills-catalog.ts");
      const name = param(req.params["name"], "name");
      try {
        res.json(skillView(await readSkill(options.root, name)));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Skill not found.";
        if (message === "Invalid skill name.") {
          res.status(400).json({ error: message });
          return;
        }
        res.status(404).json({ error: "Skill not found." });
      }
    })
  );

  router.put(
    "/skills/:name",
    asyncRoute(async (req, res) => {
      const { writeSkill } = await import("../../core/catalog/skills-catalog.ts");
      const name = param(req.params["name"], "name");
      if (isAgentKitSkill(name)) {
        res.status(403).json({ error: "AgentKit release skills are read-only." });
        return;
      }
      const content = (req.body as { content?: unknown }).content;
      if (typeof content !== "string") {
        res.status(400).json({ error: "content must be a string." });
        return;
      }
      try {
        res.json(await writeSkill(options.root, name, content));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Skill not found.";
        if (message.startsWith("Packaged skills are read-only")) {
          res.status(403).json({ error: message });
          return;
        }
        if (message === "Invalid skill name.") {
          res.status(400).json({ error: message });
          return;
        }
        res.status(404).json({ error: "Skill not found." });
      }
    })
  );

  router.get(
    "/kernel/:section",
    kernelLimiter,
    asyncRoute(async (req, res) => {
      const { readFile } = await import("node:fs/promises");
      const section = param(req.params["section"], "section").replace(/[^a-z0-9-]/gi, "");
      const sectionFile = containedPath(path.join(options.root, "kernel"), `${section}.md`);
      if (!sectionFile) {
        res.status(404).json({ error: "Section not found." });
        return;
      }
      try {
        const content = await readFile(sectionFile, "utf8");
        res.json({ name: section, content });
      } catch {
        res.status(404).json({ error: "Section not found." });
      }
    })
  );

  return router;
}
