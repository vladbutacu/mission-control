import { inspectFailedJob, runFailedJobAgain } from "../../autonomy/failed-job.ts";
import { inspectJobResolution, resolveJobReview } from "../../autonomy/job-review-resolution.ts";
import { manualRequest } from "../../autonomy/job-claims.ts";
import { Router } from "express";

import { runAutonomyJob, setAutonomyJobRunMode, setAutonomyJobStatus } from "../../autonomy/jobs.ts";
import type { AutonomyJobStatus, AutonomyRunMode } from "../../autonomy/jobs.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";

export function createAutonomyRouter(options: ServerOptions): Router {
  const router = Router();

  function failedTarget(id: string | string[] | undefined, project: unknown) {
    const jobId = param(id, "id");
    if (project !== undefined && typeof project !== "string") throw Error("Invalid project scope.");
    return { jobId, ...(project !== undefined ? { projectId: project } : {}) };
  }

  router.get("/autonomy/failed-jobs/:id", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store").json(await inspectFailedJob(options.root, failedTarget(req.params["id"], req.query["projectId"])));
  }));

  router.post("/autonomy/failed-jobs/:id/retry", (req, res, next) => {
    if (req.get("Origin") !== req.protocol + "://" + req.get("Host") || !req.is("application/json")) {
      res.status(403).json({ error: "Open the job in Mission Control to continue." });
      return;
    }
    next();
  }, asyncRoute(async (req, res) => {
    const { requestId, failureAt } = req.body ?? {};
    if (typeof requestId !== "string" || typeof failureAt !== "string" || !Number.isFinite(Date.parse(failureAt))) {
      res.status(400).json({ error: "Invalid rerun request." });
      return;
    }
    res.json(await runFailedJobAgain(options.root, failedTarget(req.params["id"], req.query["projectId"]), requestId, failureAt));
  }));

  router.get(
    "/autonomy/reviews/:id",
    asyncRoute(async (req, res) => {
      res.set("Cache-Control", "no-store").json(await inspectJobResolution(options.root, param(req.params["id"], "id")));
    })
  );

  router.post("/autonomy/reviews/:id/resolve", (req, res, next) => {
    if (req.get("Origin") !== req.protocol + "://" + req.get("Host")) {
      res.status(403).json({ error: "Open the review in Mission Control to continue." });
      return;
    }
    if (!req.is("application/json")) {
      res.status(415).json({ error: "A JSON request is required." });
      return;
    }
    next();
  }, asyncRoute(async (req, res) => {
    const { token, decision, evidence } = req.body ?? {};
    if (typeof token !== "string" || typeof decision !== "string" || typeof evidence !== "string") {
      res.status(400).json({ error: "Invalid review decision." });
      return;
    }
    const id = param(req.params["id"], "id");
    const accepted = await resolveJobReview(options.root, id, "operator", token, decision, evidence);
    const current = await inspectJobResolution(options.root, id);
    if (!accepted || current.status !== "resolved" || current.decision !== decision || current.token !== token) {
      res.status(409).json({ error: "Review changed or remains pending. Inspect it again." });
      return;
    }
    res.json(current);
  }));

  router.post(
    "/autonomy/jobs/:id/run",
    asyncRoute(async (req, res) => {
      const invocation = manualRequest(req.body?.requestId);
      if (!invocation) {
        res.status(400).json({ error: "Invalid job request ID." });
        return;
      }
      res.json(await runAutonomyJob(options.root, param(req.params["id"], "id"), invocation));
    })
  );

  router.post(
    "/autonomy/jobs/:id/run-mode",
    asyncRoute(async (req, res) => {
      const body = req.body as { runMode?: AutonomyRunMode };
      res.json(
        await setAutonomyJobRunMode(options.root, param(req.params["id"], "id"), body.runMode ?? "manual")
      );
    })
  );

  router.post(
    "/autonomy/jobs/:id/status",
    asyncRoute(async (req, res) => {
      const body = req.body as { status?: AutonomyJobStatus };
      res.json(
        await setAutonomyJobStatus(options.root, param(req.params["id"], "id"), body.status ?? "paused")
      );
    })
  );

  return router;
}