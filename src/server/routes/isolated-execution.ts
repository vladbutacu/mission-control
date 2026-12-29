import { Router } from "express";
import { approveIsolation, disableIsolation, isolationCapability, isolationDigest, parseIsolationPolicy, readIsolation } from "../../core/agents/isolation/policy.ts";
import { getProject } from "../../core/projects/registry.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";

export function createIsolationRouter(options: ServerOptions) {
  const router = Router();
  const base = "/projects/:id/isolation";
  async function project(value: string | string[] | undefined) {
    const id = param(value, "id");
    if (!await getProject(options.root, id)) throw new Error("Project not found.");
    return id;
  }
  router.get(base, asyncRoute(async (req, res) => {
    const approved = await readIsolation(options.root, await project(req.params["id"]));
    res.json({ approved: approved ?? null, platform: process.platform,
      headless: isolationCapability(process.platform, "headless"), interactive: false, acp: false });
  }));
  router.post(base + "/preview", asyncRoute(async (req, res) => {
    const id = await project(req.params["id"]);
    const policy = parseIsolationPolicy(req.body);
    res.json({ policy, digest: isolationDigest(policy), current: (await readIsolation(options.root, id))?.digest ?? null });
  }));
  router.put(base, asyncRoute(async (req, res) => {
    const id = await project(req.params["id"]);
    const body = req.body as { policy?: unknown; digest?: unknown; current?: unknown };
    if (typeof body.digest !== "string" || (body.current !== null && typeof body.current !== "string"))
      throw new Error("Explicit approval and the previous digest are required.");
    await approveIsolation(options.root, id, parseIsolationPolicy(body.policy), body.digest, body.current);
    res.json({ ok: true });
  }));
  router.delete(base, asyncRoute(async (req, res) => {
    const id = await project(req.params["id"]);
    if (typeof req.body?.digest !== "string") throw new Error("The current policy digest is required.");
    await disableIsolation(options.root, id, req.body.digest);
    res.json({ ok: true });
  }));
  return router;
}
