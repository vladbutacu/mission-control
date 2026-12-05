import { agentKitInstallation, isAgentKitSkill } from "../../core/catalog/agentkit.ts";
import path from "node:path";
import { Router } from "express";

import { listAutonomyJobs } from "../../autonomy/jobs.ts";
import { attachAutonomyJobRuntime } from "../../autonomy/runtime.ts";
import { listProjects } from "../../core/projects/registry.ts";
import { listProjectJobs } from "../../core/projects/scoped-autonomy.ts";
import {
  adoptAmbiguousLegacyOverride,
  clearStageAgentOverride,
  isRegisteredModelPool,
  loadStageAgentOverrides,
  setStageAgentOverride,
  unregisteredModelPoolMessage
} from "../../core/agents/stage-agents.ts";
import {
  adoptAmbiguousLegacyModelPoolOverride,
  clearStageModelPoolOverride,
  loadStageModelPoolOverrides,
  setStageModelPoolOverride
} from "../../core/agents/stage-model-pools.ts";
import { loadAgentConfig } from "../../core/agents/config/store.ts";
import { loadAllMergedExtensions } from "../../core/agents/extensions/launch.ts";
import { loadUsageSnapshots } from "../../core/agents/config/usage-store.ts";
import { getIntakeSession } from "../../core/intake/intake.ts";
import { ensureHarnessRepository } from "../../core/bootstrap/repository.ts";
import { loadHarnessSettings, updateHarnessSettings, type HarnessSettings } from "../../core/settings.ts";
import { completeTargets } from "../../core/paths/targets.ts";
import { containedPath } from "../../core/paths/contained.ts";
import { DEFAULT_WORKFLOW_ID, listWorkflowSummaries, loadWorkflow, toWorkflowMetadata } from "../../core/workflows/index.ts";
import { loadConnectorsState } from "../../connectors/connections.ts";
import { listAllMemoryPages } from "../../memory/store.ts";
import { editorSummaries } from "../../core/editors/registry.ts";
import { listAllRuns } from "../../core/tasks/runs.ts";
import { listTasks } from "../../core/tasks/tasks.ts";
import { listInflightTaskIds } from "../../runtime/sessions.ts";
import { listInteractiveWaits } from "../../terminal/interactive-control.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";
import { saveAiPreference, saveJobTier } from "./ai-preferences.ts";
import { createRouteRateLimiter } from "../rate-limit.ts";
import { getBackupSchedule } from "../../core/backup/schedule.ts";

export function createSettingsRouter(options: ServerOptions): Router {
  const router = Router();
  const kernelLimiter = createRouteRateLimiter(60);

  router.get(
    "/state",
    asyncRoute(async (_req, res) => {
      await ensureHarnessRepository(options.root);
      const [tasks, runs, memoryPages, autonomyJobList, workflows, intakeSession, settings, agentConfig, agentUsageSnapshots, agentExtensions, backupSchedule] =
        await Promise.all([
          listTasks(options.root),
          listAllRuns(options.root),
          listAllMemoryPages(options.root),
          listAutonomyJobs(options.root),
          listWorkflowSummaries(options.root),
          getIntakeSession(options.root),
          loadHarnessSettings(options.root),
          loadAgentConfig(options.root),
          loadUsageSnapshots(options.root),
          loadAllMergedExtensions(options.root, { testMode: options.testMode === true }),
          getBackupSchedule(options.root)
        ]);
      const agents = agentConfig.tools.map((tool) => ({
        id: tool.id,
        displayName: tool.displayName,
        supportsEffort: tool.supportsEffort
      }));
      const autonomyJobs = await attachAutonomyJobRuntime(options.root, autonomyJobList);

      // Add scope metadata to harness jobs
      const harnessJobs = autonomyJobs.map((job) => ({
        ...job,
        scope: "harness" as const
      }));

      // Load project jobs with scope metadata
      const projects = await listProjects(options.root);
      const projectJobsArrays = await Promise.all(
        projects.map(async (project) => {
          const jobs = await listProjectJobs(options.root, project.id);
          return jobs.map((job) => ({
            ...job,
            scope: "project" as const,
            scopeId: project.id,
            scopeLabel: project.name
          }));
        })
      );
      const projectJobs = projectJobsArrays.flat();

      // Combine harness and project jobs
      const autonomyJobsWithScope = [...harnessJobs, ...projectJobs];
      const defaultWorkflow = await loadWorkflow(options.root, DEFAULT_WORKFLOW_ID);
      res.json({
        root: options.root,
        connectors: await loadConnectorsState(options.root),
        tasks,
        runs,
        memoryPages,
        autonomyJobs: autonomyJobsWithScope,
        projects,
        workflows,
        workflow: await toWorkflowMetadata(options.root, defaultWorkflow),
        ...(await (async () => {
          const [stageAgents, stageModelPools] = await Promise.all([
            loadStageAgentOverrides(options.root),
            loadStageModelPoolOverrides(options.root)
          ]);
          return {
            stageAgentOverrides: stageAgents.overrides,
            stageModelPoolOverrides: stageModelPools.overrides,
            ...(stageAgents.ambiguousLegacy
              ? { ambiguousStageAgentOverrides: stageAgents.ambiguousLegacy }
              : {}),
            ...(stageModelPools.ambiguousLegacy
              ? { ambiguousStageModelPoolOverrides: stageModelPools.ambiguousLegacy }
              : {})
          };
        })()),
        inflightTaskIds: listInflightTaskIds(),
        interactiveSessions: listInteractiveWaits(),
        editors: editorSummaries(),
        activityThresholds: settings.activityThresholds,
        intakeSession,
        settings,
        agents,
        agentConfig,
        agentUsageSnapshots,
        agentExtensions,
        backupSchedule
      });
    })
  );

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
      res.json(await updateHarnessSettings(options.root, body));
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
