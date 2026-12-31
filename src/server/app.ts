import { viewerOrigin } from "../assistant/service/viewer-origin.ts";
import type { RunStore } from "../assistant/automation-watch.ts";
import type { AutomationPlanner } from "../assistant/automation.ts";
import { createMetricsRouter } from "./routes/metrics.ts";
import express from "express";
import path from "node:path";

import { createGoogleRouter } from "./routes/google.ts";
import { createGoogleConnectors, type GoogleConnectors } from "../connectors/google/index.ts";
import { getConnectorVault, setConnectorVault } from "../connectors/vault/index.ts";
import { subscribeStateEvents } from "./events.ts";
import { checkRequest } from "./host-guard.ts";
import { createAutonomyRouter } from "./routes/autonomy.ts";
import { createAgentConfigRouter } from "./routes/agent-config.ts";
import type { AssistantSettings } from "../assistant/personal/settings.ts";
import { registerMcpSources } from "./routes/assistant-mcp.ts";
import { registerAssistantSettings } from "./routes/assistant-settings.ts";
import { registerAssistantAccess } from "./routes/assistant-access.ts";
import { registerAssistantSimulation } from "./routes/assistant.ts";
import { createAttachmentsRouter } from "./routes/attachments.ts";
import { createLegacyPrPlansRouter } from "./routes/legacy-pr-plans.ts";
import { createConnectorsRouter } from "./routes/connectors.ts";
import { createIntakeRouter } from "./routes/intake.ts";
import { createMemoryRouter } from "./routes/memory.ts";
import { createProposalsRouter } from "./routes/proposals.ts";
import { createTrustedVerificationRouter } from "./routes/trusted-verification.ts";
import { createIsolationRouter } from "./routes/isolated-execution.ts";
import { createProjectsRouter } from "./routes/projects.ts";
import { createRunsRouter } from "./routes/runs.ts";
import { createRuntimeAssetsRouter } from "./routes/runtime-assets.ts";
import { createSettingsRouter } from "./routes/settings.ts";
import { createTasksRouter } from "./routes/tasks.ts";
import { createTaskPrRefreshRouter } from "./routes/task-pr-refresh.ts";
import { createEvidenceRouter } from "./routes/revision-evidence.ts";
import { createShutdownRouter } from "./routes/shutdown.ts";
import { createVersionRouter } from "./routes/version.ts";
import { createWorkflowsRouter } from "./routes/workflows.ts";
import { createTerminalRouter } from "./routes/terminal.ts";
import { createHistoryRouter } from "./routes/history.ts";
import { createProviderConditionsRouter } from "./routes/provider-conditions.ts";
import { createBackupScheduleRouter } from "./routes/backup-schedule.ts";
import type { ServerOptions } from "./routes/helpers.ts";
import { createAgentKitPluginRouter } from "./routes/agentkit-plugin.ts";
import { ComparisonConflict } from "../core/baseline/review-source.ts";
import { PlanDecisionConflict } from "../core/tasks/plan-decisions.ts";
import { acquireStateWriteLease, runInStateWriteContext } from "../core/backup/archive.ts";
import { menuAttention } from "./menu-status.ts";

export type { ServerOptions } from "./routes/helpers.ts";

export function createServer(options: ServerOptions & {
  automationPlanner?: AutomationPlanner; automationStore?: RunStore; samViewer?: string; sam?: AssistantSettings; google?: GoogleConnectors;
}): express.Express {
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

  const viewer = viewerOrigin(options.samViewer ?? process.env["HARNESS_SAM_VIEWER_ORIGIN"]);
  const activeViewer = () => options.sam ? viewerOrigin(options.sam.origin) : viewer;
  registerAssistantSettings(app, options.sam);
  registerMcpSources(app, options.root, options.sam);
  if (options.sam || (viewer && (options.samViewer || process.env["HARNESS_SAM_SAMPLE_ACCESS"] === "1"))) {
    registerAssistantAccess(app, activeViewer);
  }

  // Attachments are uploaded as base64 JSON; allow a larger body only on that
  // path. Registered before the default parser, which skips bodies it has
  // already consumed, so other endpoints keep the 1mb ceiling.
  app.use("/api/attachments", express.json({ limit: "32mb" }));
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/menu-attention", async (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ status: await menuAttention(options.root).catch(() => "stale") });
  });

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

  if (viewer || options.sam) {
    app.get(["/api/state", "/api/state/shell"], (req, res, next) => {
      const current = activeViewer();
      if (current && req.hostname === "127.0.0.1") res.set("X-Sam-Viewer-Origin", current).set("Cache-Control", "no-store");
      next();
    });
  }

  if (process.env["HARNESS_SAM_SIMULATION"] === "1") {
    registerAssistantSimulation(app, process.env["HARNESS_SAM_FEEDBACK"] === "1" ? options.root : undefined, options.automationPlanner, options.automationStore);
  }

  app.get("/.well-known/appspecific/com.chrome.devtools.json", (_req, res) => {
    res.status(204).end();
  });
  app.use("/.well-known", (_req, res) => res.status(204).end());

  app.get("/api/events", (_req, res) => {
    subscribeStateEvents(res);
  });

  app.use("/api", createAgentKitPluginRouter(options));
  app.use("/api", createSettingsRouter(options));
  app.use("/api", createAgentConfigRouter(options));
  app.use("/api", createAttachmentsRouter(options));
  app.use("/api", createIntakeRouter(options));
  app.use("/api", createTasksRouter(options));
  app.use("/api", createTaskPrRefreshRouter(options));
  app.use("/api", createEvidenceRouter(options));
  app.use("/api", createHistoryRouter(options));
  app.use("/api", createProviderConditionsRouter(options));
  app.use("/api", createBackupScheduleRouter(options));
  app.use("/api", createRunsRouter(options));
  app.use("/api", createMetricsRouter(options));
  app.use("/api", createMemoryRouter(options));
  app.use("/api", createAutonomyRouter(options));
  app.use("/api", createProposalsRouter(options));
  app.use("/api", createProjectsRouter(options));
  app.use("/api", createTrustedVerificationRouter(options));
  app.use("/api", createIsolationRouter(options));
  app.use("/api", createLegacyPrPlansRouter(options));
  const google = options.google ?? createGoogleConnectors(options.root, options.vault ?? getConnectorVault(options.root));
  app.use("/api/connectors/google", createGoogleRouter(google));
  app.use("/api", createConnectorsRouter(options));
  app.use("/api", createWorkflowsRouter(options));
  app.use("/api", createRuntimeAssetsRouter(options));
  app.use("/api", createVersionRouter(options));
  app.use("/api", createShutdownRouter(options));
  app.use("/api", createTerminalRouter(options));

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found" });
  });

  if (process.env["HARNESS_SAM_SIMULATION"] === "1") {
    app.use((req, res, next) => {
      // The simulation's self-only policy cannot embed the paired IPv6 viewer.
      if (!viewer || req.hostname !== "127.0.0.1" || req.query["simulation"] !== undefined) {
        res.set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
      }
      next();
    });
  }
  // Packed releases can have identical HTML sizes and timestamps but reference different bundles.
  app.get(["/", "/index.html"], express.static(staticDir, {
    etag: false,
    lastModified: false,
    setHeaders: res => res.setHeader("Cache-Control", "no-store")
  }));
  app.use(express.static(staticDir));

  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = error instanceof Error ? error.message : "Unexpected error";
    res.status(error instanceof PlanDecisionConflict || error instanceof ComparisonConflict ? 409 : 400).json({ error: message });
  });

  return app;
}
