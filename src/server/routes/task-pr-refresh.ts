import { Router } from "express";
import { getTask } from "../../core/tasks/store.ts";
import { refreshTaskPr } from "../../core/tasks/pr-refresh.ts";
import { asyncRoute, connectorVaultOptions, param, type ServerOptions } from "./helpers.ts";

export function createTaskPrRefreshRouter(options: ServerOptions): Router {
  const router = Router();
  router.post("/tasks/:id/refresh-pr", asyncRoute(async (req, res) => {
    const task = await getTask(options.root, param(req.params["id"], "id"));
    if (!task) {
      res.status(404).json({ error: "Task not found." });
      return;
    }
    const result = await refreshTaskPr(options.root, task, connectorVaultOptions(options));
    res.json({ outcome: result.outcome });
  }));
  return router;
}
