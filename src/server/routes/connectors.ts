import { randomUUID } from "node:crypto";
import { Router } from "express";

import {
  connectWithGhCli,
  connectWithToken,
  disconnectConnector,
  listConnectorResources,
  patchConnectorConfig
} from "../../connectors/connections.ts";
import { discoverIssues, listDiscoveredIssues, startDiscoveredIssue } from "../../connectors/issue-discovery.ts";
import { recordOperationalEvent } from "../../core/tasks/history.ts";
import { asConnectorProviderId, asyncRoute, connectorVaultOptions, param, type ServerOptions } from "./helpers.ts";

export function createConnectorsRouter(options: ServerOptions): Router {
  const router = Router();

  router.post(
    "/connectors/:providerId/connect",
    asyncRoute(async (req, res) => {
      const providerId = asConnectorProviderId(param(req.params["providerId"], "providerId"));
      const method = typeof req.body?.method === "string" ? req.body.method : "token";

      if (method === "gh") {
        if (providerId !== "github") {
          res.status(400).json({ error: "GitHub CLI auth is only available for GitHub." });
          return;
        }
        res.json(await connectWithGhCli(options.root, { ...connectorVaultOptions(options), actor: "operator" }));
        return;
      }

      const token = typeof req.body?.token === "string" ? req.body.token : "";
      res.json(await connectWithToken(options.root, providerId, token, { ...connectorVaultOptions(options), actor: "operator" }));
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
      const connection = await patchConnectorConfig(
        options.root,
        param(req.params["connectionId"], "connectionId"),
        req.body?.config ?? req.body ?? {},
        "operator"
      );
      res.json(connection);
    })
  );

  router.get(
    "/connectors/:connectionId/resources",
    asyncRoute(async (req, res) => {
      const resources = await listConnectorResources(
        options.root,
        param(req.params["connectionId"], "connectionId"),
        {
          ...connectorVaultOptions(options),
          refresh: req.query["refresh"] === "1" || req.query["refresh"] === "true"
        }
      );
      res.json(resources);
    })
  );

  router.post(
    "/connectors/:connectionId/import",
    asyncRoute(async (req, res) => {
      const id = param(req.params["connectionId"], "connectionId");
      const issues = await discoverIssues(options.root, id, connectorVaultOptions(options));
      await recordOperationalEvent(options.root, {
        id: `connector:${id}:import:${randomUUID()}`,
        eventTime: new Date().toISOString(),
        actor: "operator",
        action: "connector_imported",
        outcome: "success",
        summary: `Discovered ${issues.length} open ticket${issues.length === 1 ? "" : "s"}.`,
        targetId: id,
        targetTitle: "Provider connection"
      });
      res.json(issues);
    })
  );

  router.get("/connectors/:connectionId/issues", asyncRoute(async (req, res) => {
    res.json(await listDiscoveredIssues(options.root, param(req.params["connectionId"], "connectionId")));
  }));

  router.post("/connectors/:connectionId/issues/start", asyncRoute(async (req, res) => {
    const id = param(req.params["connectionId"], "connectionId");
    res.json(await startDiscoveredIssue(options.root, id, req.body?.key, connectorVaultOptions(options)));
  }));

  return router;
}
