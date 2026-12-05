import { Router } from "express";
import { AgentKitManager, PluginConflict, PluginInputError } from "../../core/plugins/agentkit-manager.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

export function createAgentKitPluginRouter(options: ServerOptions, manager = new AgentKitManager(options.root)) {
  const router = Router();
  router.get(
    "/plugins/agentkit",
    asyncRoute(async (_req, res) => {
      res.set("Cache-Control", "no-store").json(await manager.status());
    })
  );
  router.post(["/plugins/agentkit/check", "/plugins/agentkit/apply"], (req, res, next) => {
    if (req.get("Origin") !== req.protocol + "://" + req.get("Host")) {
      res.status(403).json({ error: "Open plugin settings in Mission Control to continue." });
      return;
    }
    if (!req.is("application/json")) {
      res.status(415).json({ error: "A JSON request is required." });
      return;
    }
    next();
  });
  router.post(
    "/plugins/agentkit/check",
    asyncRoute(async (_req, res) => {
      try {
        res.json(await manager.check());
      } catch (error) {
        res
          .status(502)
          .json({
            error: error instanceof Error ? error.message : "Could not check the official AgentKit release."
          });
      }
    })
  );
  router.post(
    "/plugins/agentkit/apply",
    asyncRoute(async (req, res) => {
      try {
        res.json(await manager.apply(req.body));
      } catch (error) {
        res
          .status(error instanceof PluginConflict ? 409 : error instanceof PluginInputError ? 400 : 502)
          .json({ error: error instanceof Error ? error.message : "Could not change the AgentKit plugin." });
      }
    })
  );
  return router;
}
