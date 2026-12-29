import crypto from "node:crypto";
import { clearAgentSession } from "../agents/session.ts";
import { canApprovePlan, extractPlanFromTask } from "../prompts/plan-approval.ts";
import { fastForwardToImplementStep } from "../workflows/run.ts";
import { findImplementationStepId, loadWorkflow } from "../workflows/index.ts";
import type { HarnessMessage, HarnessTask } from "../types.ts";
import { applyOverrideClearing } from "./status.ts";
import { approveVersionedPlan, PlanDecisionConflict } from "./plan-decisions.ts";
import { EntityNotFoundError } from "./errors.ts";
import { getTask, updateTask } from "./store.ts";
function now(): string { return new Date().toISOString(); }

export async function approvePlanForImplementation(
  root: string, taskId: string, version?: number, actor = "unknown", contract?: unknown,
  expected?: { runId: string | null; stepId: string | null; updatedAt: string }
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task?.workflowRun) throw new EntityNotFoundError("task", taskId);
  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  if (task.workflowRun.reviewPolicy) return approveVersionedPlan(root, taskId, workflow, version, actor, contract);
  if (contract !== undefined) throw new PlanDecisionConflict("Execution contracts require versioned plan approval.");
  if (task.workflowRun.executionPolicy) throw new PlanDecisionConflict(`${workflow.name} does not declare a plan review step.`);
  if (expected && ((task.runId ?? null) !== expected.runId || task.workflowRun.currentStepId !== expected.stepId ||
      task.updatedAt !== expected.updatedAt)) throw new PlanDecisionConflict("The plan changed. Refresh before approving it.");
  if (!canApprovePlan(task, workflow)) throw new Error("Task is not on a planning step with a plan ready for approval.");

  const implementationStepId = findImplementationStepId(workflow);
  const forwarded = fastForwardToImplementStep(workflow, task.workflowRun);
  if (!forwarded || !implementationStepId || forwarded.currentStepId !== implementationStepId) {
    throw new Error("Could not advance workflow to the implementation step.");
  }
  const timestamp = now();
  const systemMessage: HarnessMessage = {
    id: crypto.randomUUID(), author: "system", body: "Operator approved the plan. Starting implementation.", createdAt: timestamp
  };
  const planText = extractPlanFromTask(task);
  const descriptionWithPlan = task.description?.includes("## Plan") || !planText
    ? task.description : `${task.description}\n\n## Plan\n\n${planText}`;
  return updateTask(root, taskId, current => {
    if (expected && ((current.runId ?? null) !== expected.runId || current.workflowRun?.currentStepId !== expected.stepId ||
        current.updatedAt !== expected.updatedAt)) throw new PlanDecisionConflict("The plan changed. Refresh before approving it.");
    return applyOverrideClearing({
      ...current, description: descriptionWithPlan, workflowRun: forwarded,
      messages: [...(current.messages ?? []), systemMessage], ...clearAgentSession(), updatedAt: timestamp
    }, workflow);
  }, { history: (_previous, next) => ({
    id: `${taskId}:plan-approved:${crypto.randomUUID()}`, eventTime: timestamp, actor, action: "plan_approved",
    outcome: "success", summary: "Approved the implementation plan.", taskId: next.id, taskTitle: next.title,
    ...(next.projectId ? { projectId: next.projectId } : {})
  }) });
}
