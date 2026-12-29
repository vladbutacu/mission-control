import { proposeReviewComparison } from "../../core/baseline/review-comparison.ts";
import { evaluationContext, localSkillWriter, skillEvaluationService, type TrialRequest } from "../../core/baseline/skill-evaluation.ts";
import { createSkillTrialRunner } from "../../core/baseline/skill-trial-runner.ts";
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

  const evaluationInput = (id: string, value: unknown): TrialRequest => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid evaluation request.");
    const body = value as Record<string, unknown>;
    if (typeof body["projectId"] !== "string" || typeof body["candidate"] !== "string" ||
        !Array.isArray(body["caseIds"]) || !body["caseIds"].every(item => typeof item === "string")) throw Error("Select a project, candidate and holdout sample.");
    return { proposalId: id, projectId: body["projectId"], candidate: body["candidate"],
      caseIds: body["caseIds"], derived: [] };
  };
  const service = (executor?: Awaited<ReturnType<typeof createSkillTrialRunner>>) => skillEvaluationService(options.root, {
    context: (input, allowAdopted, rollbackRecovery) => evaluationContext(options.root, input, allowAdopted, rollbackRecovery), execute: executor?.execute ?? (async () => { throw Error("Evaluation unavailable."); }), mode: "live", write: (skill, expected, content) => localSkillWriter(options.root, skill, expected, content)
  });

  router.post("/proposals/:id/skill-evaluation/prepare", asyncRoute(async (req, res) => {
    try {
      const input = evaluationInput(param(req.params["id"], "id"), req.body);
      const context = await evaluationContext(options.root, input);
      const cases = context.cases.map(({ id, sourceRunId }) => ({ id, sourceRunId }));
      res.json({ skill: context.skill, baseline: context.baseline, model: context.model, effort: context.effort,
        criteria: "Every case passes all protected checks with zero regressions. Provider cost and available intervention data are reported separately.",
        projectId: context.projectId, isolation: context.isolation, budget: context.budget, cases });
    } catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : "Evaluation unavailable." }); }
  }));

  router.get("/proposals/:id/skill-evaluation", asyncRoute(async (req, res) => {
    const id = param(req.params["id"], "id");
    const current = service();
    res.json(await current.get(id));
  }));

  router.post("/proposals/:id/skill-evaluation", asyncRoute(async (req, res) => {
    try {
      const input = evaluationInput(param(req.params["id"], "id"), req.body);
      const current = service(await createSkillTrialRunner(options.root, input.projectId));
      await current.run(input, report => res.status(report.state === "running" ? 202 : 200).json(report));
    } catch (error) {
      if (res.headersSent) console.error("Could not finalize skill evaluation.", error);
      else res.status(409).json({ error: error instanceof Error ? error.message : "Evaluation failed." });
    }
  }));

  router.post("/proposals/:id/skill-evaluation/:action", asyncRoute(async (req, res) => {
    try {
      const id = param(req.params["id"], "id");
      const action = req.params["action"];
      if (action !== "adopt" && action !== "rollback") return res.status(404).end();
      const input = evaluationInput(id, req.body);
      const current = service();
      res.json(await current.decide(input, String(req.body?.evaluationId ?? ""), action));
    } catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : "Evaluation changed." }); }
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
