import { routeIdentity } from "../agents/config/profile.ts";
import { hash } from "node:crypto";
import { loadAgentConfig } from "../agents/config/store.ts";
import { inspectStepRoutingDecision } from "../runs/routing-inspect.ts";
import { isTaskRunning } from "../tasks/status.ts";
import { updateTask } from "../tasks/store.ts";
import type { HarnessTask } from "../types.ts";
import { loadWorkflow } from "../workflows/index.ts";
import { listInflightTaskIds } from "../../runtime/sessions.ts";
import type { ReviewTeamConfig } from "./review-team.ts";

function eligible(task: HarnessTask) {
  return !!task.workflowRun && ["code-feature", "code-feature-v2", "code-feature-v3"].includes(task.workflowRun.workflowId) && !task.reviewTeamConfig &&
    !task.resolution && !task.upstream?.closedAt && !task.workflowRun.completedSteps.includes("review") &&
    !isTaskRunning(task, listInflightTaskIds());
}

export async function reviewTeamPreview(root: string, task: HarnessTask) {
  if (!eligible(task)) throw Error("Select an idle Code Feature ticket before review.");
  const [workflow, routing, bundle] = await Promise.all([
    loadWorkflow(root, task.workflowRun!.workflowId), inspectStepRoutingDecision(root, task, "review"), loadAgentConfig(root),
  ]);
  const step = workflow.steps["review"];
  const route = routing?.decision;
  const pool = route && bundle.pools.find(p => p.enabled && p.id === route.modelPoolId && p.toolId === route.harness);
  if (step?.kind !== "review" || !pool || !bundle.tools.some(t => t.id === pool.toolId && t.enabled)) {
    throw Error("Configure an available reviewer for Code Feature first.");
  }
  const common = {
    model: { toolId: pool.toolId, modelPoolId: pool.id, name: pool.displayName, identity: routeIdentity(pool) },
    skills: step.skill ? [step.skill] : [],
    permittedEvidence: ["Candidate diff", "Base revision", "Ticket and review instructions"],
    estimatedCost: { billing: pool.cost ?? (pool.tier === "free" ? "free" : "unknown"), ...(pool.rates && { rates: pool.rates }) },
  };
  const config: ReviewTeamConfig = {
    version: 1, maxConcurrency: 2,
    roles: [
      { ...common, id: "correctness", label: "Correctness",
        instructions: "Find behavior defects, data loss and regressions. Cite the changed lines and a concrete failing case." },
      { ...common, id: "test-coverage", label: "Test coverage",
        instructions: "Identify missing or ineffective regression tests. Cite the behavior and a case that could pass incorrectly." },
    ],
  };
  return { config, ref: hash("sha256", JSON.stringify([task.id, task.updatedAt, config])) };
}

export async function saveReviewTeam(root: string, task: HarnessTask, ref: string) {
  const preview = await reviewTeamPreview(root, task);
  if (preview.ref !== ref) throw Error("The reviewer changed. Preview the team again.");
  await updateTask(root, task.id, current => {
    if (!eligible(current) || current.updatedAt !== task.updatedAt) throw Error("The ticket changed. Preview again.");
    return { ...current, reviewTeamConfig: preview.config, updatedAt: new Date().toISOString() };
  });
  return preview.config;
}
