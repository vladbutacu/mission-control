import { createRouteRateLimiter } from "../rate-limit.ts";
import express from "express";
import type { GoogleConnectors } from "../../connectors/google/index.ts";
import { record, requireGoogle, string } from "../../connectors/google/reads.ts";
import { asyncRoute, param } from "./helpers.ts";

export function createGoogleRouter(google: GoogleConnectors) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if ((origin || req.method !== "GET") && origin !== req.protocol + "://" + req.headers.host) {
      res.sendStatus(403);
      return;
    }
    if (["POST", "PATCH"].includes(req.method) && !req.is("application/json")) {
      res.sendStatus(415);
      return;
    }
    next();
  });
  router.get("/", asyncRoute(async (_req, res) => {
    res.json(await google.settings());
  }));
  router.post("/client", asyncRoute(async (req, res) => {
    const installed = record(record(req.body)["installed"]);
    await google.configure({ clientId: string(installed["client_id"]), clientSecret: string(installed["client_secret"]) },
      req.body.replace === true);
    res.sendStatus(204);
  }));
  router.post("/:provider/connect", asyncRoute(async (req, res) => {
    const provider = param(req.params["provider"], "provider");
    requireGoogle(provider === "gmail" || provider === "google-calendar");
    res.json(await google.connect(provider));
  }));
  router.get("/pending/:id", asyncRoute(async (req, res) => {
    res.json(google.pending(param(req.params["id"], "id")));
  }));
  router.delete("/pending/:id", asyncRoute(async (req, res) => {
    google.cancel(param(req.params["id"], "id"));
    res.sendStatus(204);
  }));
  router.get("/accounts/:id/calendars", asyncRoute(async (req, res) => {
    res.json(await google.calendars(param(req.params["id"], "id")));
  }));
  router.patch("/accounts/:id", asyncRoute(async (req, res) => {
    const { share, target, calendarIds, monitor } = record(req.body);
    requireGoogle(monitor === undefined || typeof monitor === "boolean");
    requireGoogle(typeof share === "boolean" && (calendarIds === undefined || Array.isArray(calendarIds)));
    await google.select(param(req.params["id"], "id"), {
      ...(monitor !== undefined && { monitor }),
      share, ...(share && { target: string(target) }),
      ...(calendarIds && { calendarIds: calendarIds.map(string) }),
    });
    res.sendStatus(204);
  }));
  router.post("/accounts/:id/reply", asyncRoute(async (req, res) => {
    res.json(await google.connectReply(param(req.params["id"], "id")));
  }));
  router.post("/accounts/:id/reply/verification", createRouteRateLimiter(30), asyncRoute(async (req, res) => {
    const id = param(req.params["id"], "id");
    const body = record(req.body);
    const action = body["action"];
    if (action === "send" || action === "cancel") {
      requireGoogle(Object.keys(body).length === 2);
      res.json(await google.verifyMailbox(id, { action, ref: string(body["ref"]) }));
      return;
    }
    requireGoogle(Object.keys(body).length === 1 && (action === "preview" || action === "reconcile"));
    res.json(await google.verifyMailbox(id, { action }));
  }));
  router.delete("/accounts/:id/reply", asyncRoute(async (req, res) => {
    await google.revokeReply(param(req.params["id"], "id"));
    res.sendStatus(204);
  }));
  router.post("/accounts/:id/calendar-move", asyncRoute(async (req, res) => {
    res.json(await google.connectCalendarMove(param(req.params["id"], "id")));
  }));
  router.delete("/accounts/:id/calendar-move", asyncRoute(async (req, res) => {
    await google.revokeCalendarMove(param(req.params["id"], "id"));
    res.sendStatus(204);
  }));
  router.delete("/accounts/:id", asyncRoute(async (req, res) => {
    res.json(await google.disconnect(param(req.params["id"], "id")));
  }));
  router.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(400).json({ error: "Could not update Google access. Check the connection and try again." });
  });
  return router;
}
