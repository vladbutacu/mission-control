import { Router } from "express";

import { streamRunEvents } from "../../core/runs/events.ts";
import { aggregateUsageEventStream, summarizeTaskUsage } from "../../core/runs/usage-aggregate.ts";
import { listRuns } from "../../core/tasks/runs.ts";
import { getTask } from "../../core/tasks/tasks.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";

export function createTaskUsageRouter(options: ServerOptions): Router {
  const router = Router();

  router.get(
    "/tasks/:id/usage",
    asyncRoute(async (req, res) => {
      const task = await getTask(options.root, param(req.params["id"], "id"));
      if (!task) {
        res.status(404).json({ error: "Task not found." });
        return;
      }

      const runs = (await listRuns(options.root, task.projectId)).filter((run) => run.taskId === task.id);
      const usageRuns = [];
      for (const run of runs) {
        usageRuns.push({
          runId: run.id,
          usage: await aggregateUsageEventStream(streamRunEvents(options.root, run.id, ["usage"]))
        });
      }
      res.json(summarizeTaskUsage(usageRuns));
    })
  );

  return router;
}
