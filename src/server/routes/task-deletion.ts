import { Router } from "express";

import { isProviderStillRunning } from "../../core/bootstrap/steering-recovery.ts";
import { EntityNotFoundError } from "../../core/tasks/errors.ts";
import { listAllRuns, updateRun } from "../../core/tasks/runs.ts";
import { deleteTask, getTask } from "../../core/tasks/tasks.ts";
import { withStoppedTask } from "../../runtime/task-execution.ts";
import { asStringArray, asyncRoute, param, type ServerOptions } from "./helpers.ts";

async function removeTicket(root: string, id: string) {
  return withStoppedTask(root, id, async () => {
    const task = await getTask(root, id);
    if (!task) throw new EntityNotFoundError("task", id);
    const runs = (await listAllRuns(root)).filter((run) => run.taskId === id);
    if (runs.some(isProviderStillRunning)) {
      throw new Error("A previous provider is still running. Retry deletion after it stops.");
    }
    for (const run of runs.filter(({ status }) => status === "running")) {
      await updateRun(root, run.id, {
        status: "interrupted",
        completedAt: new Date().toISOString(),
        blockedReason: "No active provider remained when the ticket was deleted."
      });
    }
    return deleteTask(root, id);
  });
}

export function createTaskDeletionRouter({ root }: ServerOptions): Router {
  const router = Router();
  router.delete("/tasks/:id", asyncRoute(async (req, res) => {
    res.json(await removeTicket(root, param(req.params["id"], "id")));
  }));
  router.post("/tasks/delete", asyncRoute(async (req, res) => {
    const ids = new Set(asStringArray((req.body as { ids?: unknown } | undefined)?.ids));
    const failures: { id: string; error: string }[] = [];
    let deleted = 0;
    for (const id of ids) {
      try {
        await removeTicket(root, id);
        deleted++;
      } catch (error) {
        if (error instanceof EntityNotFoundError && error.kind === "task") continue;
        failures.push({ id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    res.json({ deleted, ...(failures.length ? { failures } : {}) });
  }));
  return router;
}
