import path from "node:path";
import { Router } from "express";

import { cleanRuns, listAllRuns } from "../../core/tasks/runs.ts";
import { getTask } from "../../core/tasks/tasks.ts";
import { parseRunId } from "../../core/tasks/run-id.ts";
import { readRunEvents, subscribeRunEvents, type RunEvent } from "../../core/runs/events.ts";
import { inspectRunRoutingDecision } from "../../core/runs/routing-inspect.ts";
import { containedPath } from "../../core/paths/contained.ts";
import { usesStructuredExecution } from "../../core/workflows/review-policy.ts";
import { deliverOperatorMessageToLiveTurn } from "../../runtime/sessions.ts";
import { requestSteeringPause, SteeringConflictError, submitSteeringCommand } from "../../runtime/steering.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";
import { TaskAttemptConflict } from "../../core/tasks/errors.ts";
import { stopRun } from "./run-control.ts";
import { createRouteRateLimiter } from "../rate-limit.ts";

export function createRunsRouter(options: ServerOptions): Router {
  const router = Router();
  const tailLimiter = createRouteRateLimiter(600);
  const artifactLimiter = createRouteRateLimiter(60);

  router.post(
    ["/runs/:runId/kill", "/runs/:runId/cancel"],
    asyncRoute(async (req, res) => {
      const runId = parseRunId(param(req.params["runId"], "runId"));
      const run = (await listAllRuns(options.root)).find((candidate) => candidate.id === runId);
      const task = run && await getTask(options.root, run.taskId);
      if (!task || !usesStructuredExecution(task.workflowRun)) {
        try {
          res.json(await stopRun(options.root, runId));
        } catch (error) {
          if (!(error instanceof TaskAttemptConflict)) throw error;
          res.status(409).json({ code: "STALE_ATTEMPT", error: error.message });
        }
        return;
      }
      try {
        const aborted = await requestSteeringPause(options.root, task.id, runId);
        res.status(202).json({ killed: false, aborted, pauseRequested: true });
      } catch (error) {
        if (!(error instanceof SteeringConflictError)) throw error;
        res.status(409).json({ error: error.message, code: error.code });
      }
    })
  );

  router.post(
    "/runs/:runId/input",
    asyncRoute(async (req, res) => {
      const runId = parseRunId(param(req.params["runId"], "runId"));
      const body = (req.body ?? {}) as { text?: unknown; commandId?: unknown };
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) {
        res.status(400).json({ error: "text is required." });
        return;
      }
      const run = (await listAllRuns(options.root)).find((candidate) => candidate.id === runId);
      if (!run) {
        res.status(404).json({ error: "Run not found." });
        return;
      }
      const task = await getTask(options.root, run.taskId);
      if (usesStructuredExecution(task?.workflowRun)) {
        try {
          const { steering } = await submitSteeringCommand({
            root: options.root, taskId: run.taskId, targetRunId: runId, commandId: body.commandId, text, actor: "operator"
          });
          const delivered = steering.status !== "queued";
          res.status(delivered ? 200 : 202).json({ delivered, steering });
        } catch (error) {
          if (!(error instanceof SteeringConflictError)) throw error;
          res.status(409).json({ delivered: false, error: error.message, code: error.code });
        }
        return;
      }
      const result = deliverOperatorMessageToLiveTurn(run.taskId, text, runId);
      if (!result.delivered) {
        res.status(409).json({ delivered: false, error: "Run is not accepting mid-turn input." });
        return;
      }
      res.json({ delivered: true });
    })
  );

  router.post(
    "/runs/clean",
    asyncRoute(async (req, res) => {
      const projectId = (req.query["projectId"] as string | undefined)?.trim() || undefined;
      res.json(await cleanRuns(options.root, projectId));
    })
  );

  router.get(
    "/runs/:runId/events",
    asyncRoute(async (req, res) => {
      const runId = parseRunId(param(req.params["runId"], "runId"));
      const offset = Number(req.get("Last-Event-ID") ?? req.query["since"]);
      const since = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();
      res.write(": connected\n\n");

      let lastSent = since;
      let pending: RunEvent[] | undefined = [];
      const writeEvent = (event: RunEvent): void => {
        if (event.seq <= lastSent || res.destroyed) return;
        lastSent = event.seq;
        res.write(`id: ${event.seq}\nevent: run-event\ndata: ${JSON.stringify(event)}\n\n`);
      };
      const unsubscribe = subscribeRunEvents(runId, (event) => {
        if (pending) pending.push(event);
        else writeEvent(event);
      });
      const heartbeat = setInterval(() => res.write(": keepalive\n\n"), 30_000);
      heartbeat.unref?.();
      const close = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
      res.once("close", close);
      try {
        for (const event of await readRunEvents(options.root, runId, since)) writeEvent(event);
        for (const event of pending) writeEvent(event);
        pending = undefined;
      } catch (error) {
        close();
        throw error;
      }
    })
  );

  router.get(
    "/runs/:runId/tail",
    tailLimiter,
    asyncRoute(async (req, res) => {
      const runId = parseRunId(param(req.params["runId"], "runId"));
      const since = Math.max(0, Number((req.query["since"] as string) ?? 0) || 0);
      const logFile = containedPath(path.join(options.root, "data", "runs"), path.join(runId, "log.txt"));
      if (!logFile) {
        res.status(400).json({ error: "runId must stay inside the runs directory." });
        return;
      }
      try {
        const { open, stat } = await import("node:fs/promises");
        const info = await stat(logFile);
        if (since >= info.size) {
          res.json({ size: info.size, chunk: "", endOfFile: false });
          return;
        }
        const handle = await open(logFile, "r");
        try {
          const length = info.size - since;
          const buf = Buffer.allocUnsafe(length);
          await handle.read(buf, 0, length, since);
          res.json({ size: info.size, chunk: buf.toString("utf8"), endOfFile: false });
        } finally {
          await handle.close();
        }
      } catch (err: unknown) {
        const error = err as NodeJS.ErrnoException;
        if (error.code === "ENOENT") {
          res.json({ size: 0, chunk: "", endOfFile: false });
          return;
        }
        res.status(404).json({ error: error.message ?? "log not found" });
      }
    })
  );

  router.get(
    "/runs/:runId/routing",
    asyncRoute(async (req, res) => {
      const view = await inspectRunRoutingDecision(options.root, parseRunId(param(req.params["runId"], "runId")));
      if (!view) {
        res.status(404).json({ error: "Run routing not found." });
        return;
      }
      res.json(view);
    })
  );

  router.get(
    "/runs/:runId/artifacts/:fileName",
    artifactLimiter,
    asyncRoute(async (req, res) => {
      const base = path.join(options.root, "data", "runs");
      const artifact = containedPath(
        base,
        path.join(parseRunId(param(req.params["runId"], "runId")), param(req.params["fileName"], "fileName"))
      );
      if (!artifact) {
        res.status(400).json({ error: "Artifact must stay inside the runs directory." });
        return;
      }
      res.sendFile(path.relative(base, artifact), { root: base });
    })
  );

  return router;
}
