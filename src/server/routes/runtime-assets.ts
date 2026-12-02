import { Router } from "express";

import {
  diffRuntimeAsset,
  applyWorkflowRoutingMigration,
  inspectRuntimeAssets,
  keepRuntimeAsset,
  migrateRuntimeAssets,
  previewWorkflowRoutingMigration,
  readRuntimeAssetsManifest,
  resetRuntimeAsset,
  WorkflowRoutingMigrationError,
  type WorkflowRoutingMigrationSelection,
  type RuntimeAssetKind
} from "../../core/bootstrap/runtime-assets/index.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseAssetKind(value: string): RuntimeAssetKind {
  if (value === "workflow" || value === "skill") return value;
  throw new Error(`Unknown runtime asset kind: ${value}`);
}

export function createRuntimeAssetsRouter(options: ServerOptions): Router {
  const router = Router();

  router.get(
    "/runtime-assets",
    asyncRoute(async (_req, res) => {
      const [manifest, migration] = await Promise.all([
        readRuntimeAssetsManifest(options.root),
        inspectRuntimeAssets(options.root)
      ]);
      res.json({ manifest, migration });
    })
  );

  router.post(
    "/runtime-assets/migrate",
    asyncRoute(async (_req, res) => {
      res.json(await migrateRuntimeAssets(options.root));
    })
  );

  router.post(
    "/runtime-assets/workflow-routing/preview",
    asyncRoute(async (req, res) => {
      const workflowIds = (req.body as { workflowIds?: unknown } | undefined)?.workflowIds;
      if (workflowIds !== undefined &&
          (!Array.isArray(workflowIds) || workflowIds.length > 100 ||
            !workflowIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 120))) {
        res.status(400).json({ error: "workflowIds must be an array of at most 100 workflow IDs." });
        return;
      }
      try {
        res.json(await previewWorkflowRoutingMigration(options.root, workflowIds as string[] | undefined));
      } catch (error) {
        if (error instanceof WorkflowRoutingMigrationError) {
          res.status(error.status).json({ error: error.message });
          return;
        }
        throw error;
      }
    })
  );

  router.post(
    "/runtime-assets/workflow-routing/apply",
    asyncRoute(async (req, res) => {
      const workflows = (req.body as { workflows?: unknown } | undefined)?.workflows;
      if (!Array.isArray(workflows)) {
        res.status(400).json({ error: "workflows must be an array." });
        return;
      }
      const validSelections = workflows.every((selection) =>
        typeof selection === "object" && selection !== null &&
        typeof (selection as { workflowId?: unknown }).workflowId === "string" &&
        typeof (selection as { sourceHash?: unknown }).sourceHash === "string" &&
        Array.isArray((selection as { paths?: unknown }).paths) &&
        (selection as { paths: unknown[] }).paths.every((path) => typeof path === "string")
      );
      if (!validSelections) {
        res.status(400).json({ error: "Each workflow selection needs a workflowId, sourceHash, and string paths array." });
        return;
      }
      try {
        res.json(await applyWorkflowRoutingMigration(options.root, workflows as WorkflowRoutingMigrationSelection[]));
      } catch (error) {
        if (error instanceof WorkflowRoutingMigrationError) {
          res.status(error.status).json({
            error: error.message,
            ...(error.staleWorkflowIds.length ? { staleWorkflowIds: error.staleWorkflowIds } : {})
          });
          return;
        }
        throw error;
      }
    })
  );

  router.get(
    "/runtime-assets/:kind/:id/diff",
    asyncRoute(async (req, res) => {
      const kind = parseAssetKind(param(req.params["kind"], "kind"));
      const id = param(req.params["id"], "id");
      res.json(await diffRuntimeAsset(options.root, kind, id));
    })
  );

  router.post(
    "/runtime-assets/:kind/:id/keep",
    asyncRoute(async (req, res) => {
      const kind = parseAssetKind(param(req.params["kind"], "kind"));
      const id = param(req.params["id"], "id");
      try {
        res.json(await keepRuntimeAsset(options.root, kind, id));
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  router.post(
    "/runtime-assets/:kind/:id/reset",
    asyncRoute(async (req, res) => {
      const kind = parseAssetKind(param(req.params["kind"], "kind"));
      const id = param(req.params["id"], "id");
      try {
        res.json(await resetRuntimeAsset(options.root, kind, id));
      } catch (error) {
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  return router;
}
