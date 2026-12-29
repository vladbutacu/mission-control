import { recordedVerification } from "../../core/review/trusted-verification.ts";
import { Router } from "express";
import { observeRevision, refreshEvidence, savedEvidence } from "../../core/merge-request/evidence-history.ts";
import { getTask } from "../../core/tasks/store.ts";
import { asyncRoute, connectorVaultOptions, param, type ServerOptions } from "./helpers.ts";

export function createEvidenceRouter(options: ServerOptions) {
  const router = Router();
  const path = "/tasks/:id/revision-evidence";
  const handler = asyncRoute(async (req, res) => {
    const id = param(req.params["id"], "id");
    const task = await getTask(options.root, id);
    if (!task?.mergeRequest) return res.status(404).json({ error: "No linked change." });
    const url = task.mergeRequest.url;
    const result = req.method === "GET" ? await savedEvidence(options.root, id, url) :
      await refreshEvidence(options.root, id, url, task.forgeReview?.headRevision ?? null,
        () => observeRevision(options.root, task, connectorVaultOptions(options)));
    const current = await getTask(options.root, id);
    if (current?.mergeRequest?.url !== url) return res.status(409).json({ error: "Linked change changed." });
    const latest = result.history[0];
    if (latest) latest.trusted = await recordedVerification(options.root, current.projectId, latest.head,
      current.validatedAuthorRevision?.verificationEvidence);
    const review = current.forgeReview;
    if (latest && review && review.headRevision !== latest.head && review.checkedAt >= latest.checkedAt) {
      result.error = "Revision changed. Refresh checks.";
    }
    res.json(result);
  });
  router.get(path, handler);
  router.post(path, handler);
  return router;
}
