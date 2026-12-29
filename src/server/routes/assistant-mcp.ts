import express from "express";
import type { AssistantSettings } from "../../assistant/personal/settings.ts";
import { createMcpSources } from "../../connectors/mcp/sources.ts";
import { emitStateChange } from "../../core/infra/state-bus.ts";

const base = "/api/assistant/mcp";
const actions = ["discover", "probe", "enable", "remove"] as const;

export function registerMcpSources(app: express.Express, root?: string, settings?: AssistantSettings) {
  const sources = root && settings ? createMcpSources(root, { destination: async () => {
    const current = await settings.destinationId();
    if (!current) throw Error("Sam is not configured");
    return current;
  }, destinationLabel: async () => {
    const label = await settings.destinationLabel();
    if (!label) throw Error("Sam is not configured");
    return label;
  } }) : undefined;
  app.use(base, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.originalUrl.includes("?") || ![base, ...actions.map(action => base + "/" + action)].includes(req.originalUrl)) {
      res.status(404).json({ error: "Unknown source request." }); return;
    }
    const origin = req.headers.origin;
    if (req.hostname !== "127.0.0.1" || ((origin || req.method !== "GET") && origin !== req.protocol + "://" + req.headers.host)) {
      res.status(403).json({ error: "Open Settings in Mission Control." }); return;
    }
    if (!sources) { res.status(409).json({ error: "Assistant sources are unavailable." }); return; }
    if (req.method === "GET" && req.originalUrl === base) { next(); return; }
    if (req.method !== "POST" || req.originalUrl === base || !req.is("application/json")) {
      res.status(400).json({ error: "Invalid source request." }); return;
    }
    express.json({ limit: "8kb", inflate: false })(req, res, error => {
      if (error) res.status(400).json({ error: "Invalid source request." });
      else next();
    });
  });
  if (!sources) return;
  app.get(base, async (_req, res) => {
    try { res.json(await sources.list()); } catch { res.status(503).json({ error: "Couldn’t load sources." }); }
  });
  for (const action of actions) {
    app.post(base + "/" + action, async (req, res) => {
      try {
        if (action === "discover") res.json(await sources.discover(req.body));
        else if (action === "probe") res.json(await sources.probe(req.body?.input, req.body?.tool));
        else if (action === "enable") {
          const result = await sources.enable(req.body?.review);
          emitStateChange(["settings"]);
          res.json(result);
        } else {
          await sources.remove(req.body?.id);
          emitStateChange(["settings"]);
          res.sendStatus(204);
        }
      } catch {
        res.status(400).json({ error: "Source request failed. Check the endpoint, access and supported read, then try again." });
      }
    });
  }
}
