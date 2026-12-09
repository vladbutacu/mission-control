import { assertWorkflowSkillReferences } from "../../core/workflows/skill-validation.ts";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import { parse as parseYaml } from "yaml";

import {
  DEFAULT_WORKFLOW_ID,
  ensureWorkflowFiles,
  listWorkflowSummaries,
  resetWorkflowCache,
  serializeWorkflow,
  syncWorkflowFiles,
  validateWorkflow,
  validateWorkflowId,
  workflowFilePath,
  type WorkflowDefinition
} from "../../core/workflows/index.ts";
import { withRuntimeAssetMutationLock } from "../../core/bootstrap/runtime-assets/mutation-lock.ts";
import { hasUnresolvedWorkflowTasks } from "../../core/tasks/store.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";
import { createRouteRateLimiter } from "../rate-limit.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Validate a typed workflow definition by round-tripping it through the exact
 * YAML that will be written. validateWorkflow consumes the snake_case YAML
 * document form (modifies_repo, join_policy, merge_request_*), so this ensures
 * the bytes on disk are valid and no field is silently dropped.
 */
function prepareWorkflow(def: WorkflowDefinition): { text: string; workflow: WorkflowDefinition } {
  const text = serializeWorkflow(def);
  const validated = validateWorkflow(parseYaml(text));
  return { text, workflow: validated };
}

async function persistWorkflow(
  root: string,
  text: string,
  validated: WorkflowDefinition
): Promise<WorkflowDefinition> {
  await assertWorkflowSkillReferences(root, validated);
  const file = workflowFilePath(root, validated.id);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
  resetWorkflowCache();
  return validated;
}

function sourceHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function expectedSourceHash(value: string | undefined): string | null {
  if (!value) return null;
  const unquoted = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  return /^[a-f0-9]{64}$/.test(unquoted) ? unquoted : null;
}

async function readWorkflowSource(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function createWorkflowsRouter(options: ServerOptions): Router {
  const router = Router();
  const deleteLimiter = createRouteRateLimiter(60);

  router.get(
    "/workflows",
    asyncRoute(async (_req, res) => {
      res.json(await listWorkflowSummaries(options.root));
    })
  );

  router.get(
    "/workflows/:id",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      try {
        validateWorkflowId(id);
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
        return;
      }
      try {
        await ensureWorkflowFiles(options.root);
        const loaded = await withRuntimeAssetMutationLock(options.root, async () => {
          const text = await readWorkflowSource(workflowFilePath(options.root, id));
          if (text === null) return null;
          return { text, workflow: validateWorkflow(parseYaml(text)) };
        });
        if (!loaded) {
          res.status(404).json({ error: `Unknown workflow: ${id}` });
          return;
        }
        res.setHeader("ETag", `"${sourceHash(loaded.text)}"`);
        res.json(loaded.workflow);
      } catch {
        res.status(404).json({ error: `Unknown workflow: ${id}` });
      }
    })
  );

  router.post(
    "/workflows/sync",
    asyncRoute(async (_req, res) => {
      try {
        const synced = await syncWorkflowFiles(options.root);
        res.json({ synced, workflows: await listWorkflowSummaries(options.root) });
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  router.post(
    "/workflows/validate",
    asyncRoute(async (req, res) => {
      try {
        const validated = validateWorkflow(
          parseYaml(serializeWorkflow(req.body as WorkflowDefinition))
        );
        await assertWorkflowSkillReferences(options.root, validated);
        res.json({ valid: true, workflow: validated });
      } catch (error) {
        res.status(400).json({ valid: false, error: errorMessage(error) });
      }
    })
  );

  router.post(
    "/workflows/serialize",
    asyncRoute(async (req, res) => {
      try {
        res.json({ yaml: serializeWorkflow(req.body as WorkflowDefinition) });
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  router.post(
    "/workflows/parse",
    asyncRoute(async (req, res) => {
      const text = (req.body as { yaml?: string }).yaml ?? "";
      try {
        res.json({ workflow: validateWorkflow(parseYaml(text)) });
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  router.post(
    "/workflows",
    asyncRoute(async (req, res) => {
      const def = req.body as WorkflowDefinition;
      try {
        await ensureWorkflowFiles(options.root);
        const prepared = prepareWorkflow(def);
        const created = await withRuntimeAssetMutationLock(options.root, async () => {
          const file = workflowFilePath(options.root, prepared.workflow.id);
          if (await readWorkflowSource(file) !== null) return false;
          await persistWorkflow(options.root, prepared.text, prepared.workflow);
          return true;
        });
        if (!created) {
          res.status(409).json({ error: `Workflow already exists: ${prepared.workflow.id}` });
          return;
        }
        res.status(201).json(prepared.workflow);
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  router.put(
    "/workflows/:id",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      try {
        validateWorkflowId(id);
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
        return;
      }
      const def = req.body as WorkflowDefinition;
      if (def.id !== id) {
        res.status(400).json({ error: "Workflow id in body must match the route id." });
        return;
      }
      const expectedHash = expectedSourceHash(req.header("If-Match"));
      try {
        await ensureWorkflowFiles(options.root);
        const prepared = prepareWorkflow(def);
        const outcome = await withRuntimeAssetMutationLock(options.root, async () => {
          const file = workflowFilePath(options.root, id);
          const current = await readWorkflowSource(file);
          if (current === null) return "missing" as const;
          if (!expectedHash) return "revision-required" as const;
          if (sourceHash(current) !== expectedHash) return "stale" as const;
          const previousReview = validateWorkflow(parseYaml(current)).planReview;
          const nextReview = prepared.workflow.planReview;
          if ((previousReview?.reviewStepId || nextReview?.reviewStepId) &&
              JSON.stringify(previousReview) !== JSON.stringify(nextReview) &&
              await hasUnresolvedWorkflowTasks(options.root, id)) {
            return "active-plan-review" as const;
          }
          await persistWorkflow(options.root, prepared.text, prepared.workflow);
          return "saved" as const;
        });
        if (outcome === "missing") {
          res.status(404).json({ error: `Unknown workflow: ${id}` });
          return;
        }
        if (outcome === "revision-required") {
          res.status(428).json({ error: "If-Match with the workflow revision is required." });
          return;
        }
        if (outcome === "stale") {
          res.status(412).json({ error: "Workflow changed since it was opened. Reload it before saving." });
          return;
        }
        if (outcome === "active-plan-review") {
          res.status(409).json({ error: "This workflow has active tasks. Create a successor to change its plan review steps." });
          return;
        }
        res.status(200).json(prepared.workflow);
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  router.delete(
    "/workflows/:id",
    deleteLimiter,
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      try {
        validateWorkflowId(id);
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
        return;
      }
      if (id === DEFAULT_WORKFLOW_ID) {
        res.status(400).json({ error: `Default workflow "${id}" cannot be deleted.` });
        return;
      }
      const expectedHash = expectedSourceHash(req.header("If-Match"));
      await ensureWorkflowFiles(options.root);
      const outcome = await withRuntimeAssetMutationLock(options.root, async () => {
        const file = workflowFilePath(options.root, id);
        const current = await readWorkflowSource(file);
        if (current === null) return "missing" as const;
        if (!expectedHash) return "revision-required" as const;
        if (sourceHash(current) !== expectedHash) return "stale" as const;
        await rm(file, { force: true });
        resetWorkflowCache();
        return "deleted" as const;
      });
      if (outcome === "missing") {
        res.status(404).json({ error: `Unknown workflow: ${id}` });
        return;
      }
      if (outcome === "revision-required") {
        res.status(428).json({ error: "If-Match with the workflow revision is required." });
        return;
      }
      if (outcome === "stale") {
        res.status(412).json({ error: "Workflow changed since it was opened. Reload it before deleting." });
        return;
      }
      res.status(204).end();
    })
  );

  return router;
}
