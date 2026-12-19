import { Router, type ErrorRequestHandler } from "express";

import { buildMemoryIndex, searchMemoryIndex } from "../../memory/index.ts";
import { captureMemoryPage, deleteMemoryPage, getMemoryPage, listMemoryPages, NoteConflict, NoteMissing } from "../../memory/store.ts";
import type { MemoryPageInput } from "../../memory/store.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

/** Resolve the required project scope for a memory request, or null when absent. */
function memoryProjectId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function noteReference(query: Record<string, unknown>) {
  const { id, revision } = query;
  if (typeof id !== "string" || !id || typeof revision !== "string" || !/^[1-9]\d*$/.test(revision) ||
    !Number.isSafeInteger(Number(revision))) return undefined;
  return { id, revision: Number(revision) };
}

const noteError: ErrorRequestHandler = (error, _req, res, next) => {
  if (error instanceof NoteConflict) res.status(409).json({ error: error.message });
  else if (error instanceof NoteMissing) res.status(404).json({ error: "Project note not found." });
  else next(error);
};

export function createMemoryRouter(options: ServerOptions): Router {
  const router = Router();

  router.get(
    "/memory/pages",
    asyncRoute(async (req, res) => {
      const projectId = memoryProjectId(req.query["projectId"]);
      if (!projectId) {
        res.status(400).json({ error: "projectId is required." });
        return;
      }
      res.json(await listMemoryPages(options.root, projectId));
    })
  );

  router.post(
    "/memory/pages",
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as MemoryPageInput & { projectId?: string };
      const projectId = memoryProjectId(body.projectId);
      if (!projectId) {
        res.status(400).json({ error: "projectId is required." });
        return;
      }
      res.status(201).json(await captureMemoryPage(options.root, projectId, body));
    })
  );

  router.post(
    "/memory/index/rebuild",
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { targetPaths?: string[]; projectId?: string };
      const projectId = memoryProjectId(body.projectId);
      if (!projectId) {
        res.status(400).json({ error: "projectId is required." });
        return;
      }
      if (body.targetPaths !== undefined && (!Array.isArray(body.targetPaths) || body.targetPaths.length)) {
        res.status(400).json({ error: "Only project evidence can be indexed." });
        return;
      }
      res.json(await buildMemoryIndex(options.root, projectId));
    })
  );

  router.get(
    "/memory/index/search",
    asyncRoute(async (req, res) => {
      const projectId = memoryProjectId(req.query["projectId"]);
      if (!projectId) {
        res.status(400).json({ error: "projectId is required." });
        return;
      }
      const query = typeof req.query["q"] === "string" ? req.query["q"] : "";
      res.json(await searchMemoryIndex(options.root, projectId, query));
    })
  );

  router.get(
    /^\/memory\/pages\/(.+)$/,
    asyncRoute(async (req, res) => {
      const projectId = memoryProjectId(req.query["projectId"]);
      const encodedSlug = (req.params as Record<string, string>)["0"];
      if (!projectId || !encodedSlug) {
        res.status(400).json({ error: "projectId and slug are required." });
        return;
      }
      const expected = noteReference(req.query);
      if (!expected && ("id" in req.query || "revision" in req.query)) {
        res.status(400).json({ error: "Supply a project note ID and revision." });
        return;
      }
      const page = await getMemoryPage(options.root, projectId, encodedSlug);
      if (expected && (expected.id !== page.id || expected.revision !== page.revision)) throw new NoteConflict();
      res.json(page);
    })
  );

  router.delete(
    /^\/memory\/pages\/(.+)$/,
    asyncRoute(async (req, res) => {
      const projectId = memoryProjectId(req.query["projectId"]);
      const encodedSlug = (req.params as Record<string, string>)["0"];
      if (!projectId || !encodedSlug) {
        res.status(400).json({ error: "projectId and slug are required." });
        return;
      }
      const expected = noteReference(req.query);
      if (!expected) {
        res.status(400).json({ error: "Supply the reviewed note ID and revision." });
        return;
      }
      const removed = await deleteMemoryPage(options.root, projectId, encodedSlug, expected);
      if (!removed) {
        res.status(404).json({ error: "Memory page not found" });
        return;
      }
      res.status(204).end();
    })
  );

  router.use(noteError);
  return router;
}
