import { Router } from "express";

import { setConditionDismissal, listProviderConditions, markProviderConditionsRead } from "../../core/agents/provider-conditions.ts";
import { emitStateChange } from "../../core/infra/state-bus.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

export function createProviderConditionsRouter(options: ServerOptions): Router {
  const router = Router();

  router.get(
    "/provider-conditions",
    asyncRoute(async (req, res) => {
      const pageSize = typeof req.query["pageSize"] === "string" ? Number(req.query["pageSize"]) : undefined;
      const cursor = typeof req.query["cursor"] === "string" ? req.query["cursor"] : undefined;
      res.json(await listProviderConditions(options.root, {
        dismissed: req.query["dismissed"] === "1", queue: req.query["queue"] === "1",
        ...(pageSize !== undefined ? { pageSize } : {}),
        ...(cursor ? { cursor } : {})
      }));
    })
  );

  router.post(
    "/provider-conditions/read",
    asyncRoute(async (req, res) => {
      const episodeIds = (req.body as { episodeIds?: unknown } | undefined)?.episodeIds;
      if (!Array.isArray(episodeIds) || episodeIds.length > 100 ||
          !episodeIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 500)) {
        res.status(400).json({ error: "episodeIds must contain at most 100 non-empty provider condition IDs." });
        return;
      }
      const marked = await markProviderConditionsRead(options.root, episodeIds as string[]);
      if (marked > 0) emitStateChange(["tasks"]);
      res.json({ marked });
    })
  );

  router.post(
    ["/provider-conditions/dismiss", "/provider-conditions/restore"],
    asyncRoute(async (req, res) => {
      const { id, lastSeenAt } = req.body ?? {};
      if (typeof id !== "string" || !id || id.length > 500 || typeof lastSeenAt !== "string" || !Number.isFinite(Date.parse(lastSeenAt))) {
        res.status(400).json({ error: "Select a warning to dismiss." });
        return;
      }
      const dismissed = req.path.endsWith("/dismiss");
      if (!await setConditionDismissal(options.root, id, lastSeenAt, dismissed)) {
        res.status(409).json({ error: "This warning changed. Review the latest update." });
        return;
      }
      emitStateChange(["tasks"]);
      res.json({ dismissed });
    })
  );

  return router;
}
