import { canApprovePlan } from "../prompts/plan-approval.ts";
import crypto from "node:crypto";
import { assertReviewSnapshot } from "../baseline/review-source.ts";
import type { HarnessTask, Resolution } from "../types.ts";
import { loadWorkflow } from "../workflows/index.ts";
import { effectiveStepNeedsApproval, isVersionedPlanStep } from "../workflows/review-policy.ts";
import { getCurrentStep, markStepApproved } from "../workflows/run.ts";
import { EntityNotFoundError, TaskAttemptConflict } from "./errors.ts";
import { PlanDecisionConflict } from "./plan-decisions.ts";
import { applyOverrideClearing } from "./status.ts";
import { getTask, updateTask } from "./store.ts";

export async function resolveComparison(root: string, task: HarnessTask, resolution: Resolution, actor: string,
  expected?: { runId: string | null; stepId: string | null }): Promise<HarnessTask> {
  if (task.resolution) return task;
  const approved = resolution === "completed";
  if (approved) await assertReviewSnapshot(root, task.comparisonFingerprint!, task.comparisonPlanningSkill);
  const timestamp = new Date().toISOString();
  return updateTask(root, task.id, current => {
    if (current.resolution) return current;
    if (expected && ((current.runId ?? null) !== expected.runId || (current.workflowRun?.currentStepId ?? null) !== expected.stepId)) {
      throw new TaskAttemptConflict();
    }
    const run = current.workflowRun!;
    return {
      ...current, resolution, updatedAt: timestamp, completedAt: timestamp,
      ...(approved ? { approvedAt: timestamp, workflowRun: markStepApproved(run, run.currentStepId) } : {})
    };
  }, { history: (previous, next) => previous.resolution ? undefined : {
    id: `${task.id}:comparison:${next.resolution}`, eventTime: timestamp, actor,
    action: "workflow_comparison_decision", outcome: "success",
    summary: approved ? "Approved the workflow comparison." : "Rejected the workflow comparison.",
    taskId: task.id, taskTitle: task.title
  } });
}

export async function approveTask(root: string, taskId: string, actor = "unknown",
  expected?: { runId: string | null; stepId: string | null }): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task) throw new EntityNotFoundError("task", taskId);
  if (expected && ((task.runId ?? null) !== expected.runId || (task.workflowRun?.currentStepId ?? null) !== expected.stepId)) {
    throw new TaskAttemptConflict();
  }
  if (task.comparisonFingerprint) return resolveComparison(root, task, "completed", actor, expected);
  if (!task.workflowRun) throw new Error(`Task ${taskId} has no workflow run.`);

  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  const timestamp = new Date().toISOString();
  return updateTask(root, taskId, (current) => {
    if (expected && ((current.runId ?? null) !== expected.runId || (current.workflowRun?.currentStepId ?? null) !== expected.stepId)) {
      throw new TaskAttemptConflict();
    }
    const run = current.workflowRun!;
    const step = getCurrentStep(workflow, run);
    if (isVersionedPlanStep(run, step.id)) {
      throw new PlanDecisionConflict("This step requires a versioned plan decision.");
    }
    if (expected && canApprovePlan(current, workflow)) {
      throw new PlanDecisionConflict("Use the plan approval action to review the current plan.");
    }
    const workflowRun = effectiveStepNeedsApproval(step, run) ? markStepApproved(run, step.id) : run;
    return applyOverrideClearing(
      {
        ...current,
        workflowRun,
        approvedAt: current.approvedAt ?? timestamp,
        updatedAt: timestamp
      },
      workflow
    );
  }, { history: (previous, next) => {
    const stepId = previous.workflowRun?.currentStepId ?? "unknown";
    return {
      id: `${taskId}:approval:${stepId}:${crypto.randomUUID()}`,
      eventTime: timestamp,
      actor,
      action: "step_approved",
      outcome: "success",
      summary: `Approved workflow step ${stepId}.`,
      taskId: next.id,
      taskTitle: next.title,
      ...(next.projectId ? { projectId: next.projectId } : {})
    };
  } });
}
