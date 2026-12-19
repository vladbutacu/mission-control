import { readStoredSettings } from "../../core/settings.ts";
import { readStoredProjects } from "../../core/projects/registry.ts";
import type { Router } from "express";
import { stateDomains, type StateDomain } from "../../shared/state-scopes.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";
import { createStatePages } from "./state-pages.ts";
import { loadStateSnapshot } from "./state-snapshot.ts";

function isDomain(value: string): value is StateDomain {
  return stateDomains.some(domain => domain === value);
}

function parseQuery(query: URLSearchParams) {
  if (query.has("cursor")) {
    const cursor = query.get("cursor");
    return query.size === 1 && cursor && cursor.length <= 128 ? { cursor } : null;
  }
  const scopes = query.getAll("scope");
  const limit = query.get("limit") ?? "100";
  if (!scopes.length || scopes.length > stateDomains.length || !scopes.every(isDomain) ||
      query.size !== scopes.length + Number(query.has("limit")) ||
      !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 200) return null;
  return { scopes, limit: Number(limit) };
}

export function registerStateRoutes(router: Router, options: ServerOptions) {
  const pages = createStatePages();
  router.get("/state/shell", asyncRoute(async (_req, res) => {
    res.set("Cache-Control", "no-store");
    const [{ theme }, projects] = await Promise.all([readStoredSettings(options.root), readStoredProjects(options.root)]);
    res.json({ theme, projects });
  }));

  router.get("/state/preferences", asyncRoute(async (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ root: options.root, settings: await readStoredSettings(options.root) });
  }));

  router.get("/state", asyncRoute(async (_req, res) => {
    res.json({ root: options.root, ...await loadStateSnapshot(options, stateDomains) });
  }));

  router.get("/state/scopes", asyncRoute(async (req, res) => {
    const query = parseQuery(new URL(req.originalUrl, "http://localhost").searchParams);
    res.set("Cache-Control", "no-store");
    if (!query) {
      res.status(422).json({ error: "Invalid state query." });
      return;
    }
    const result = "cursor" in query
      ? pages.resume(query.cursor)
      : pages.first(await loadStateSnapshot(options, query.scopes), query.limit);
    if (!result) {
      res.status(409).json({ error: "State snapshot expired. Restart this query." });
      return;
    }
    res.json(result);
  }));
}
