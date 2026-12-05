import { proposeReviewComparison } from "../../core/baseline/review-comparison.ts";
import { Router } from "express";

import { isProposalTicket } from "../../core/proposals/ticket.ts";
import { proposalTaskToRecord } from "../../core/proposals/proposals.ts";
import { approveTask, cancelTask, getTask } from "../../core/tasks/tasks.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";

export function createProposalsRouter(options: ServerOptions): Router {
  const router = Router();

  let comparing = false;
  router.post("/proposals/compare-review-checks", asyncRoute(async (req, res) => {
    if (comparing) {
      res.status(409).json({ error: "A review comparison is already running." });
      return;
    }
    const planningSkill = req.body?.planningSkill;
    if (planningSkill !== undefined && (typeof planningSkill !== "string" || !planningSkill.trim())) {
      res.status(400).json({ error: "Select a catalog skill." });
      return;
    }
    comparing = true;
    try {
      res.json(await proposeReviewComparison(options.root, planningSkill));
    } finally {
      comparing = false;
    }
  }));

  router.post(
    "/proposals/:id/approve",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const task = await getTask(options.root, id);
      if (!task || !isProposalTicket(task)) {
        res.status(404).json({ error: `Proposal not found: ${id}` });
        return;
      }
      if (task.resolution === "completed" || task.resolution === "cancelled") {
        res.json(proposalTaskToRecord(task));
        return;
      }
      res.json(proposalTaskToRecord(await approveTask(options.root, id, "operator")));
    })
  );

  router.post(
    "/proposals/:id/reject",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const task = await getTask(options.root, id);
      if (!task || !isProposalTicket(task)) {
        res.status(404).json({ error: `Proposal not found: ${id}` });
        return;
      }
      res.json(proposalTaskToRecord(await cancelTask(options.root, id)));
    })
  );

  return router;
}
