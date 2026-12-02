import { Router } from "express";

import {
  configureBackupSchedule,
  getBackupSchedule,
  type BackupScheduleConfig
} from "../../core/backup/schedule.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

export function createBackupScheduleRouter(options: ServerOptions): Router {
  const router = Router();

  router.get(
    "/backups/schedule",
    asyncRoute(async (_req, res) => {
      res.json(await getBackupSchedule(options.root));
    })
  );

  router.put(
    "/backups/schedule",
    asyncRoute(async (req, res) => {
      const body = req.body as Partial<BackupScheduleConfig>;
      if (
        typeof body.enabled !== "boolean" ||
        typeof body.destination !== "string" ||
        typeof body.intervalHours !== "number" ||
        typeof body.retentionCount !== "number"
      ) {
        res.status(400).json({ error: "enabled, destination, intervalHours, and retentionCount are required." });
        return;
      }
      res.json(await configureBackupSchedule(options.root, {
        enabled: body.enabled,
        destination: body.destination,
        intervalHours: body.intervalHours,
        retentionCount: body.retentionCount
      }));
    })
  );

  return router;
}
