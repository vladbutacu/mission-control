import { Router } from "express";

import { listOperationalHistory } from "../../core/tasks/history.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

export function createHistoryRouter(options: ServerOptions): Router {
  const router = Router();

  router.get(
    "/history",
    asyncRoute(async (req, res) => {
      const pageSize = typeof req.query["pageSize"] === "string" ? Number(req.query["pageSize"]) : undefined;
      const cursor = typeof req.query["cursor"] === "string" ? req.query["cursor"] : undefined;
      const taskId = typeof req.query["taskId"] === "string" ? req.query["taskId"] : undefined;
      const projectId = typeof req.query["projectId"] === "string" ? req.query["projectId"] : undefined;
      const runId = typeof req.query["runId"] === "string" ? req.query["runId"] : undefined;
      const q = typeof req.query["q"] === "string" ? req.query["q"] : undefined;
      const actor = typeof req.query["actor"] === "string" ? req.query["actor"] : undefined;
      const action = typeof req.query["action"] === "string" ? req.query["action"] : undefined;
      const from = typeof req.query["from"] === "string" ? req.query["from"] : undefined;
      const to = typeof req.query["to"] === "string" ? req.query["to"] : undefined;
      const history = await listOperationalHistory(options.root, {
        ...(pageSize !== undefined ? { pageSize } : {}), ...(cursor ? { cursor } : {}),
        ...(taskId ? { taskId } : {}), ...(projectId ? { projectId } : {}), ...(runId ? { runId } : {}),
        ...(q ? { q } : {}), ...(actor ? { actor } : {}), ...(action ? { action } : {}),
        ...(from ? { from } : {}), ...(to ? { to } : {})
      });
      res.json({ ...history, entries: history.entries.map((entry) => ({
        ...entry,
        actor: typeof entry.actor === "string" && entry.actor.trim() ? entry.actor : "unknown",
        taskTitle: typeof entry.taskTitle === "string" && entry.taskTitle ? entry.taskTitle : "Unknown task"
      })) });
    })
  );

  router.get(
    "/tasks/:id/history",
    asyncRoute(async (req, res) => {
      const pageSize = typeof req.query["pageSize"] === "string" ? Number(req.query["pageSize"]) : undefined;
      const cursor = typeof req.query["cursor"] === "string" ? req.query["cursor"] : undefined;
      const history = await listOperationalHistory(options.root, {
        taskId: String(req.params["id"]),
        ...(pageSize !== undefined ? { pageSize } : {}), ...(cursor ? { cursor } : {})
      });
      res.json({ ...history, entries: history.entries.map((entry) => ({
        ...entry,
        actor: typeof entry.actor === "string" && entry.actor.trim() ? entry.actor : "unknown",
        taskTitle: typeof entry.taskTitle === "string" && entry.taskTitle ? entry.taskTitle : "Unknown task"
      })) });
    })
  );

  return router;
}
