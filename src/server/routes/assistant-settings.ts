import express from "express";
import type { AssistantSettings } from "../../assistant/personal/settings.ts";
import { emitStateChange } from "../../core/infra/state-bus.ts";

const base = "/api/assistant/settings";
const parse = express.json({ limit: "24kb", inflate: false });

export function registerAssistantSettings(app: express.Express, settings?: AssistantSettings) {
  app.use(base, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.originalUrl.includes("?") || ![base, base + "/test", base + "/preview", base + "/apply"].includes(req.originalUrl)) {
      res.status(404).json({ error: "Unknown settings request." });
      return;
    }
    const origin = req.headers.origin;
    if (req.hostname !== "127.0.0.1" || ((origin || req.method !== "GET") && origin !== req.protocol + "://" + req.headers.host)) {
      res.status(403).json({ error: "Open Settings in Mission Control." });
      return;
    }
    if (!settings) {
      res.status(409).json({ error: "Provider settings are unavailable with an external or sample viewer." });
      return;
    }
    if (req.originalUrl === base && req.method === "GET") return next();
    if (req.originalUrl === base || req.method !== "POST" || !req.is("application/json")) {
      res.status(400).json({ error: "Invalid settings request." });
      return;
    }
    parse(req, res, (error?: unknown) => {
      if (error) res.status(400).json({ error: "Invalid settings request." });
      else next();
    });
  });
  if (!settings) return;
  app.get(base, async (_req, res) => {
    try { res.json(await settings.read()); }
    catch { res.status(503).json({ error: "Unable to load assistant settings." }); }
  });
  for (const action of ["test", "preview", "apply"] as const) {
    app.post(base + "/" + action, async (req, res) => {
      try {
        const result = await settings[action](req.body);
        if (action === "apply") emitStateChange(["chrome", "settings", "connectors"]);
        res.json(result);
      } catch {
        const error = action === "test" ? "Connection failed. Check the destination, model and credentials." :
          action === "apply" ? "Unable to switch providers. Review your settings and try again." :
            "Check the profile, URL, time zone and token limits. Reload if settings changed.";
        res.status(action === "apply" ? 409 : 400).json({ error });
      }
    });
  }
}
