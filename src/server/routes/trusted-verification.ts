import { Router } from "express";
import { getProject } from "../../core/projects/registry.ts";
import {
  approveTrustedVerification, parseTrustedPolicy, readTrustedVerification, trustedPolicyDigest
} from "../../core/review/trusted-verification.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";

export function createTrustedVerificationRouter(options: ServerOptions): Router {
  const router = Router();
  async function projectId(value: string | string[] | undefined): Promise<string> {
    const id = param(value, "id");
    if (!await getProject(options.root, id)) throw new Error("Project not found.");
    return id;
  }
  router.get("/projects/:id/trusted-verification", asyncRoute(async (req, res) => {
    res.json({ approved: await readTrustedVerification(options.root, await projectId(req.params["id"])) ?? null });
  }));
  router.post("/projects/:id/trusted-verification/preview", asyncRoute(async (req, res) => {
    const id = await projectId(req.params["id"]);
    const policy = parseTrustedPolicy(req.body);
    const current = await readTrustedVerification(options.root, id);
    res.json({ policy, digest: trustedPolicyDigest(policy), currentDigest: current?.digest ?? null });
  }));
  router.put("/projects/:id/trusted-verification", asyncRoute(async (req, res) => {
    const id = await projectId(req.params["id"]);
    const body = (req.body ?? {}) as { policy?: unknown; approvedDigest?: unknown; expectedDigest?: unknown };
    if (typeof body.approvedDigest !== "string" ||
        (body.expectedDigest !== null && typeof body.expectedDigest !== "string")) {
      res.status(400).json({ error: "Explicit policy approval and the previous digest are required." });
      return;
    }
    await approveTrustedVerification(options.root, id, parseTrustedPolicy(body.policy), body.approvedDigest, body.expectedDigest);
    res.json({ approved: await readTrustedVerification(options.root, id) });
  }));
  return router;
}
