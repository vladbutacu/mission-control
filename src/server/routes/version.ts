import { Router } from "express";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readInstallationToken } from "../dashboard-access.ts";
import { updateReturnRoute } from "../../core/system/update-route.ts";

import type { UpdateAttempt } from "../../../scripts/update-record.mjs";
import { readPackageMeta } from "../../core/system/version.ts";
import {
  applyUpdate,
  cancelIdleUpdate,
  getVersionStatus,
  hasQueuedIdleUpdate,
  queueIdleUpdate,
  readUpdateOutcome,
  claimUpdate,
  currentUpdate,
  isSystemIdle,
  stopAllWork,
  type ApplyContext
} from "../../core/system/update.ts";
import { createRouteRateLimiter } from "../rate-limit.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

/**
 * Derive the package root from this module's location as a last resort. Only
 * meaningful in the source tree; the server entry passes an explicit
 * `packageRoot` (correct under any install layout, including the bundled
 * dist/server.js where import.meta.url would be wrong).
 */
function defaultPackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function publicAttempt(attempt: UpdateAttempt | null) {
  if (!attempt) return null;
  const { installation: _installation, candidate: _candidate, ownerPid: _ownerPid, buildToken: _buildToken, ...status } = attempt;
  return status;
}

export function createVersionRouter(options: ServerOptions): Router {
  const router = Router();

  function resolvePackageRoot(): string {
    return options.packageRoot ?? defaultPackageRoot();
  }

  function applyContext(packageRoot: string, packageName: string, fromVersion: string): ApplyContext {
    const ctx: ApplyContext = {
      root: options.root,
      packageRoot,
      packageName,
      fromVersion
    };
    if (options.updateSpawn) ctx.spawnUpdater = options.updateSpawn;
    if (options.updateExit) ctx.scheduleExit = options.updateExit;
    return ctx;
  }

  async function versionStatus(refresh = false) {
    const packageRoot = resolvePackageRoot();
    const meta = await readPackageMeta(packageRoot);
    const status = await getVersionStatus({
      root: options.root,
      packageRoot,
      packageName: meta.name,
      installed: meta.version,
      refresh
    });
    return { ...status, attempt: publicAttempt(currentUpdate(options.root)), lastUpdate: await readUpdateOutcome(options.root) };
  }

  router.get("/version", asyncRoute(async (_req, res) => {
    res.json(await versionStatus());
  }));

  router.post(
    "/version/check",
    createRouteRateLimiter(10),
    asyncRoute(async (_req, res) => {
      try {
        res.json(await versionStatus(true));
      } catch (error) {
        res.status(502).json({ error: error instanceof Error ? error.message : "Version check failed." });
      }
    })
  );

  async function updaterAuthorized(header: string | undefined) {
    if (!header) return false;
    try {
      const expected = Buffer.from("Bearer " + await readInstallationToken(options.root));
      const supplied = Buffer.from(header);
      return supplied.length === expected.length && timingSafeEqual(supplied, expected);
    } catch { return false; }
  }

  router.post("/update/cutover", createRouteRateLimiter(30), asyncRoute(async (req, res) => {
    if (!(await updaterAuthorized(req.headers.authorization))) { res.status(403).end(); return; }
    const attempt = currentUpdate(options.root);
    if (!attempt || attempt.id !== req.body?.id || attempt.result !== null ||
        !["handoff", "prepared"].includes(attempt.stage)) { res.status(409).end(); return; }
    if (attempt.mode === "idle" && !(await isSystemIdle(options.root))) { res.status(409).end(); return; }
    if (!options.shutdown) { res.status(503).end(); return; }
    if (attempt.mode === "now") await stopAllWork(options.root);
    res.once("finish", () => { void options.shutdown?.(); });
    res.status(204).end();
  }));

  router.post(
    "/update/apply",
    asyncRoute(async (req, res) => {
      const mode = (req.body as { mode?: unknown }).mode;
      if (mode !== "now" && mode !== "idle") {
        res.status(400).json({ error: "mode must be 'now' or 'idle'." });
        return;
      }

      const packageRoot = resolvePackageRoot();
      const meta = await readPackageMeta(packageRoot);
      if (!meta.name || !meta.version) {
        res.status(400).json({ error: "Could not read installed package metadata." });
        return;
      }

      const status = await getVersionStatus({
        root: options.root,
        packageRoot,
        packageName: meta.name,
        installed: meta.version
      });
      if (!status.canSelfUpdate) {
        res
          .status(409)
          .json({ error: "Automatic update is unavailable for this install. Update manually with npm." });
        return;
      }

      if (!status.behind || !status.latest || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(status.latest)) {
        res.status(409).json({ error: "No valid target version is available." });
        return;
      }
      const target = (req.body as { target?: unknown }).target;
      if (target !== undefined && target !== status.latest) {
        res.status(409).json({ error: "The available version changed. Check the new version and try again." });
        return;
      }
      const attempt = claimUpdate(options.root, meta.version, status.latest, mode, packageRoot);
      if (!attempt) {
        res.status(409).json({ error: "An update is already in progress." });
        return;
      }
      const ctx = { ...applyContext(packageRoot, meta.name, meta.version),
        targetVersion: status.latest, attemptId: attempt.id };
      if (mode === "idle") {
        queueIdleUpdate(ctx);
        res.json({ queued: true, idleQueued: hasQueuedIdleUpdate(), attempt: publicAttempt(attempt) });
        return;
      }
      cancelIdleUpdate();
      const capability = randomBytes(32).toString("base64url");
      const returnRoute = updateReturnRoute((req.body as { route?: unknown }).route);
      const result = await applyUpdate({ ...ctx, capability, returnRoute });
      if (!result.spawned) {
        res.status(500).json({ error: "Could not start the updater. The app is still running." });
        return;
      }
      res.json({ applying: true, attempt: publicAttempt(attempt), capability });
    })
  );

  return router;
}
