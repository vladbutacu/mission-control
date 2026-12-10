import { stat } from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import { metricsReport, validDate, type Usage } from "../../core/metrics/report.ts";
import { listAllRuns } from "../../core/tasks/runs.ts";
import { listTasks } from "../../core/tasks/store.ts";
import { isRunId } from "../../core/tasks/run-id.ts";
import { aggregateUsageEventStream } from "../../core/runs/usage-aggregate.ts";
import { streamRunEvents } from "../../core/runs/events.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

async function readUsage(root: string, id: string): Promise<Usage> {
  let costUsd: number | undefined;
  async function* events() {
    for await (const event of streamRunEvents(root, id)) {
      if (event.type === "usage" && typeof event.costUsd === "number" && Number.isFinite(event.costUsd) && event.costUsd >= 0) {
        costUsd = event.costUsd;
      }
      yield event;
    }
  }
  const totals = await aggregateUsageEventStream(events());
  return costUsd === undefined ? totals : { ...totals, costUsd };
}

export function createMetricsRouter({ root }: ServerOptions) {
  const router = Router();
  const cache = new Map<string, { revision: string; usage: Promise<Usage> }>();
  router.get("/metrics", asyncRoute(async (req, res) => {
    const query: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(req.query)) {
      if (typeof value !== "string" || value.length > 512) {
        res.status(400).json({ error: "Invalid metrics filter." });
        return;
      }
      query[key] = value;
    }
    const { from = "", to = "", tz = "UTC", offset = "0" } = query;
    const days = (Date.parse(to) - Date.parse(from)) / 86400000;
    if (!validDate(from) || !validDate(to) || days < 0 || days >= 366 || !/^\d{1,9}$/.test(offset)) {
      res.status(400).json({ error: "Choose a date range of 1 to 366 days." });
      return;
    }
    let calendar: Intl.DateTimeFormat;
    try {
      calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: tz, dateStyle: "short" });
    } catch {
      res.status(400).json({ error: "Unknown time zone." });
      return;
    }
    const [runs, tasks] = await Promise.all([listAllRuns(root), listTasks(root)]);
    const ids = new Set(runs.map(run => run.id).filter(isRunId));
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    function inWindow(stamp: string | undefined) {
      const time = Date.parse(stamp ?? "");
      if (!Number.isFinite(time)) return false;
      const day = calendar.format(time);
      return day >= from && day <= to;
    }
    // Completed tasks also need earlier attempts for their lifetime cost.
    const completed = new Set(tasks.filter(task => task.resolution === "completed" && inWindow(task.completedAt))
      .map(task => task.id));
    const pending = runs.filter(run => ids.has(run.id) &&
      (inWindow(run.startedAt) || completed.has(run.taskId))).values();
    const usage = new Map<string, Usage>();
    async function worker() {
      for (const { id } of pending) {
        if (res.destroyed) return;
        const file = await stat(path.join(root, "data", "runs", id, "events.ndjson")).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!file) {
          cache.delete(id);
          continue;
        }
        const revision = [file.ino, file.size, file.mtimeMs].join("/");
        let entry = cache.get(id);
        if (entry?.revision !== revision) {
          entry = { revision, usage: readUsage(root, id) };
          cache.set(id, entry);
        }
        try {
          usage.set(id, await entry.usage);
        } catch (error) {
          if (cache.get(id) === entry) cache.delete(id);
          throw error;
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
    if (!res.destroyed) res.json(metricsReport(runs, tasks, usage, query));
  }));
  return router;
}
