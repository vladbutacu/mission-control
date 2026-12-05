import express from "express";
import path from "node:path";

import { setConnectorVault } from "../connectors/vault/index.ts";
import { subscribeStateEvents } from "./events.ts";
import { checkRequest } from "./host-guard.ts";
import { createAutonomyRouter } from "./routes/autonomy.ts";
import { createAgentConfigRouter } from "./routes/agent-config.ts";
import { createAttachmentsRouter } from "./routes/attachments.ts";
import { createLegacyPrPlansRouter } from "./routes/legacy-pr-plans.ts";
import { createConnectorsRouter } from "./routes/connectors.ts";
import { createIntakeRouter } from "./routes/intake.ts";
import { createMemoryRouter } from "./routes/memory.ts";
import { createProposalsRouter } from "./routes/proposals.ts";
import { createProjectsRouter } from "./routes/projects.ts";
import { createRunsRouter } from "./routes/runs.ts";
import { createRuntimeAssetsRouter } from "./routes/runtime-assets.ts";
import { createSettingsRouter } from "./routes/settings.ts";
import { createTasksRouter } from "./routes/tasks.ts";
import { createShutdownRouter } from "./routes/shutdown.ts";
import { createVersionRouter } from "./routes/version.ts";
import { createWorkflowsRouter } from "./routes/workflows.ts";
import { createTerminalRouter } from "./routes/terminal.ts";
import { createHistoryRouter } from "./routes/history.ts";
import { createProviderConditionsRouter } from "./routes/provider-conditions.ts";
import { createBackupScheduleRouter } from "./routes/backup-schedule.ts";
import type { ServerOptions } from "./routes/helpers.ts";
import { createAgentKitPluginRouter } from "./routes/agentkit-plugin.ts";
import { createNativeAgentRouter } from "./routes/native-agent.ts";
import { ComparisonConflict } from "../core/baseline/review-source.ts";
import { PlanDecisionConflict } from "../core/tasks/plan-decisions.ts";
import { acquireStateWriteLease, runInStateWriteContext } from "../core/backup/archive.ts";

export type { ServerOptions } from "./routes/helpers.ts";

export function createServer(options: ServerOptions): express.Express {
  const app = express();
  const staticDir = options.staticDir ?? path.resolve(process.cwd(), "dist", "ui");
  if (options.vault) {
    setConnectorVault(options.vault);
  }

  // First middleware: rejects DNS-rebinding Hosts and cross-site Origins before
  // any route, SSE stream, or static file is reached. Answers itself (no
  // next(err)) so the final error handler cannot turn the 403 into a 400.
  app.use((req, res, next) => {
    const verdict = checkRequest({ method: req.method, host: req.headers.host, origin: req.headers.origin });
    if (verdict.allowed) {
      next();
      return;
    }
    res.status(403).json({ error: verdict.reason });
  });

  // Attachments are uploaded as base64 JSON; allow a larger body only on that
  // path. Registered before the default parser, which skips bodies it has
  // already consumed, so other endpoints keep the 1mb ceiling.
  app.use("/api/attachments", express.json({ limit: "32mb" }));
  app.use(express.json({ limit: "1mb" }));

  // Keep the managed data set quiescent for an archive. SSE is read-only and
  // stays open indefinitely, so it does not participate in the write lease.
  app.use("/api", (req, res, next) => {
    if (req.path === "/events" || req.path.endsWith("/events")) {
      next();
      return;
    }
    void acquireStateWriteLease(options.root, `${req.method} ${req.path}`).then((release) => {
      let done = false;
      const releaseOnce = (): void => {
        if (done) return;
        done = true;
        delete res.locals["releaseStateWriteLease"];
        void release();
      };
      res.locals["releaseStateWriteLease"] = releaseOnce;
      res.once("finish", releaseOnce);
      res.once("close", () => {
        if (res.writableFinished) releaseOnce();
      });
      runInStateWriteContext(options.root, release, next);
    }).catch((error: unknown) => {
      res.status(503).json({
        error: error instanceof Error ? error.message : "A state backup is in progress."
      });
    });
  });

  app.get("/.well-known/appspecific/com.chrome.devtools.json", (_req, res) => {
    res.status(204).end();
  });
  app.use("/.well-known", (_req, res) => res.status(204).end());

  app.get("/api/events", (_req, res) => {
    subscribeStateEvents(res);
  });

  app.use("/api", createNativeAgentRouter(options));
  app.use("/api", createAgentKitPluginRouter(options));
  app.use("/api", createSettingsRouter(options));
  app.use("/api", createAgentConfigRouter(options));
  app.use("/api", createAttachmentsRouter(options));
  app.use("/api", createIntakeRouter(options));
  app.use("/api", createTasksRouter(options));
  app.use("/api", createHistoryRouter(options));
  app.use("/api", createProviderConditionsRouter(options));
  app.use("/api", createBackupScheduleRouter(options));
  app.use("/api", createRunsRouter(options));
  app.use("/api", createMemoryRouter(options));
  app.use("/api", createAutonomyRouter(options));
  app.use("/api", createProposalsRouter(options));
  app.use("/api", createProjectsRouter(options));
  app.use("/api", createLegacyPrPlansRouter(options));
  app.use("/api", createConnectorsRouter(options));
  app.use("/api", createWorkflowsRouter(options));
  app.use("/api", createRuntimeAssetsRouter(options));
  app.use("/api", createVersionRouter(options));
  app.use("/api", createShutdownRouter(options));
  app.use("/api", createTerminalRouter(options));

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found" });
  });

  app.use(express.static(staticDir));

  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = error instanceof Error ? error.message : "Unexpected error";
    res.status(error instanceof PlanDecisionConflict || error instanceof ComparisonConflict ? 409 : 400).json({ error: message });
  });

  return app;
}
