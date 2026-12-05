import { Router } from "express";
import { cancelTask, listTasks } from "../../core/tasks/tasks.ts";
import type { HarnessTask } from "../../core/types.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

function importedPullRequest(task: HarnessTask): string | undefined {
  if (task.source !== "github" || task.resolution || task.upstream || task.links.length !== 1) return;
  const url = task.links[0]?.url;
  return url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/.test(url) ? url : undefined;
}

export function createLegacyPrPlansRouter({ root }: ServerOptions): Router {
  const router = Router();
  const route = "/connectors/legacy-pr-plans";
  router.get(route, asyncRoute(async (_req, res) => {
    res.json((await listTasks(root)).flatMap((task) => {
      const url = importedPullRequest(task);
      return url ? [{ id: task.id, title: task.title, url }] : [];
    }));
  }));
  router.post(route + "/dismiss", asyncRoute(async (req, res) => {
    const ids: unknown = req.body?.ids;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
      res.status(400).json({ error: "Select the PR plans to dismiss." });
      return;
    }
    const selected = new Set(ids);
    let dismissed = 0;
    for (const task of await listTasks(root)) {
      if (!selected.has(task.id) || !importedPullRequest(task)) continue;
      await cancelTask(root, task.id);
      dismissed++;
    }
    res.json({ dismissed });
  }));
  return router;
}
