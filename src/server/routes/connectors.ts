import { readPollStatus } from "../../connectors/source-poll-state.ts";
import { configureAutomation, automationSources } from "../../connectors/automation-sources.ts";
import { requireConnection } from "../../connectors/discovery-coverage.ts";
import type { DiscoveryResult } from "../../shared/connector-coverage.ts";
import { previewGhAccount } from "../../connectors/gh-session.ts";
import { ProjectSelectionChanged } from "../../connectors/store.ts";
import { randomUUID } from "node:crypto";
import { Router } from "express";

import {
  connectWithGhCli,
  connectWithToken,
  disconnectConnector,
  discoverResources,
  patchConnectorConfig
} from "../../connectors/connections.ts";
import { discoverIssues, listDiscoveredIssues, startDiscoveredIssue } from "../../connectors/issue-discovery.ts";
import { recordOperationalEvent } from "../../core/tasks/history.ts";
import { asConnectorProviderId, asyncRoute, connectorVaultOptions, param, type ServerOptions } from "./helpers.ts";

function discoveryQuery(query: Record<string, unknown>) {
  const detailed = query["coverage"] === "1";
  const continuation = query["continuation"];
  if (continuation !== undefined && (!detailed || typeof continuation !== "string" || !continuation)) {
    throw new Error("Invalid discovery continuation.");
  }
  return { detailed, continuation };
}

function discoveryResponse<T>(result: DiscoveryResult<T>, detailed: boolean) {
  if (detailed) return result;
  if (result.coverage?.complete === false) throw new Error("Incomplete discovery. Refresh to retry.");
  return result.items;
}

function issueResponse(issues: Awaited<ReturnType<typeof listDiscoveredIssues>>, detailed: boolean) {
  const result = discoveryResponse(issues, detailed);
  if (!Array.isArray(result)) return result;
  return result.map(({ verifiedAt: _verified, fetchedThisScan: _fresh, ...ticket }) => ticket);
}

export function createConnectorsRouter(options: ServerOptions): Router {
  const router = Router();

  async function automationView(id: string) {
    const connection = await requireConnection(options.root, id);
    const sources = await automationSources(options.root, connection);
    if (connection.providerId === "clickup" || !sources.length) return sources;
    const status = await readPollStatus(options.root, id);
    return sources.map(row => ({ ...row, poll: status.find(item => item.revision === row.revision) }));
  }

  router.get("/connectors/:connectionId/automation", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store").json(await automationView(param(req.params["connectionId"], "connectionId")));
  }));

  router.post("/connectors/:connectionId/automation", asyncRoute(async (req, res) => {
    if (req.body?.revision === undefined) throw Error("Refresh the source before saving.");
    const id = param(req.params["connectionId"], "connectionId");
    await configureAutomation(options.root, id, req.body, connectorVaultOptions(options));
    res.json(await automationView(id));
  }));

  router.post("/connectors/:connectionId/gh-preview", asyncRoute(async (req, res) => {
    const id = param(req.params["connectionId"], "connectionId");
    res.set("Cache-Control", "no-store").json(await previewGhAccount(options.root, id));
  }));

  router.post(
    "/connectors/:providerId/connect",
    asyncRoute(async (req, res) => {
      const providerId = asConnectorProviderId(param(req.params["providerId"], "providerId"));
      const { connectionId, enroll, verifySubject, refreshGeneration, method = "token" } = req.body ?? {};
      if ((verifySubject !== undefined && (method !== "gh" || !connectionId ||
          typeof verifySubject !== "string" || !/^[1-9]\d*$/.test(verifySubject))) ||
          (refreshGeneration !== undefined && (method !== "gh" || !connectionId || verifySubject !== undefined ||
            !Number.isSafeInteger(refreshGeneration) || refreshGeneration < 1)) ||
          (method !== "gh" && method !== "token") ||
          (connectionId !== undefined && (typeof connectionId !== "string" || !connectionId.trim())) ||
          (enroll !== undefined && (enroll !== true || connectionId !== undefined))) {
        res.status(400).json({ error: "Select one account or add a new account." });
        return;
      }
      const intent = { ...connectorVaultOptions(options), actor: "operator",
        ...(connectionId !== undefined && { connectionId }), ...(enroll && { enroll: true }) };

      if (method === "gh") {
        if (providerId !== "github") {
          res.status(400).json({ error: "GitHub CLI auth is only available for GitHub." });
          return;
        }
        res.json(await connectWithGhCli(options.root, { ...intent, verifySubject, refreshGeneration }));
        return;
      }

      const token = typeof req.body?.token === "string" ? req.body.token : "";
      res.json(await connectWithToken(options.root, providerId, token, intent));
    })
  );

  router.delete(
    "/connectors/:connectionId",
    asyncRoute(async (req, res) => {
      const removed = await disconnectConnector(
        options.root,
        param(req.params["connectionId"], "connectionId"),
        { ...connectorVaultOptions(options), actor: "operator" }
      );
      if (!removed) {
        res.status(404).json({ error: "Connection not found" });
        return;
      }
      res.status(204).end();
    })
  );

  router.patch(
    "/connectors/:connectionId",
    asyncRoute(async (req, res) => {
      const config = req.body?.config ?? req.body ?? {};
      if (Object.hasOwn(config, "projectIds") && !Object.hasOwn(req.body, "expectedProjectIds")) {
        res.status(409).json({ error: "Review project access before saving." });
        return;
      }
      try {
        const connection = await patchConnectorConfig(
          options.root,
          param(req.params["connectionId"], "connectionId"),
          config,
          "operator",
          req.body?.expectedProjectIds
        );
        res.json(connection);
      } catch (error) {
        if (!(error instanceof ProjectSelectionChanged)) throw error;
        res.status(409).json({ error: error.message });
      }
    })
  );

  router.get(
    "/connectors/:connectionId/resources",
    asyncRoute(async (req, res) => {
      const { detailed, continuation } = discoveryQuery(req.query);
      const resources = await discoverResources(
        options.root,
        param(req.params["connectionId"], "connectionId"),
        {
          ...connectorVaultOptions(options),
          refresh: req.query["refresh"] === "1" || req.query["refresh"] === "true"
        }, continuation
      );
      res.json(discoveryResponse(resources, detailed));
    })
  );

  router.post(
    "/connectors/:connectionId/import",
    asyncRoute(async (req, res) => {
      const id = param(req.params["connectionId"], "connectionId");
      const { detailed, continuation } = discoveryQuery(req.query);
      const issues = await discoverIssues(options.root, id, { ...connectorVaultOptions(options), scope: req.query["scope"], detailed, refreshDependencies: req.query["refreshDependencies"] === "1", incremental: detailed && req.query["incremental"] === "1" }, continuation);
      const partial = issues.coverage?.complete === false;
      await recordOperationalEvent(options.root, {
        id: `connector:${id}:import:${randomUUID()}`,
        eventTime: new Date().toISOString(),
        actor: "operator",
        action: "connector_imported",
        outcome: partial ? "partial" : "success",
        summary: partial ? "Ticket discovery incomplete. Previous results retained." :
          `Discovered ${issues.total ?? issues.items.length} open ticket${(issues.total ?? issues.items.length) === 1 ? "" : "s"}.`,
        targetId: id,
        targetTitle: "Provider connection"
      });
      res.json(issueResponse(issues, detailed));
    })
  );

  router.get("/connectors/:connectionId/issues", asyncRoute(async (req, res) => {
    const { detailed, continuation } = discoveryQuery(req.query);
    if (continuation) throw new Error("Resume ticket discovery through import.");
    const issues = await listDiscoveredIssues(options.root, param(req.params["connectionId"], "connectionId"));
    res.json(issueResponse(issues, detailed));
  }));

  router.post("/connectors/:connectionId/issues/start", asyncRoute(async (req, res) => {
    const id = param(req.params["connectionId"], "connectionId");
    res.json(await startDiscoveredIssue(options.root, id, req.body?.key, {
      scope: req.body?.scope,
      ...connectorVaultOptions(options), expectedProjectId: req.body?.expectedProjectId
    }));
  }));

  return router;
}
