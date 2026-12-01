import { Router } from "express";
import type { ServerOptions } from "./helpers.ts";

export function createShutdownRouter(options: ServerOptions): Router {
  const router = Router();
  const shutdown = options.shutdown;

  router.post("/shutdown", (req, res) => {
    const host = req.get("Host");
    let origin: string | undefined;
    try {
      if (host) origin = new URL(`http://${host}`).origin;
    } catch {
      // Invalid hosts cannot authorize a shutdown.
    }
    if (!origin || req.get("Origin") !== origin) {
      res.status(403).json({ error: "Shutdown requires a request from the Mission Control page." });
      return;
    }
    if (!req.is("application/json")) {
      res.status(415).json({ error: "Shutdown requires JSON confirmation." });
      return;
    }
    if (req.body?.confirmed !== true) {
      res.status(400).json({ error: "Confirm shutdown before stopping Mission Control." });
      return;
    }
    if (!shutdown) {
      res.status(503).json({ error: "Web shutdown is unavailable. Use mission-control stop." });
      return;
    }
    res.once("finish", () => { void shutdown(); });
    res.status(202).json({ shuttingDown: true });
  });

  return router;
}
