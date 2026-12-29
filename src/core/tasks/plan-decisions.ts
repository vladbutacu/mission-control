import { reviewReworkIsPaused } from "../review/rework.ts";
import crypto from "node:crypto";
import { clearAgentSession } from "../agents/session.ts";
import { taskMessagesScope, taskScopes } from "../infra/state-bus.ts";
import type { HarnessTask, WorkflowRun } from "../types.ts";
import { advanceWorkflowStep, getCurrentStep } from "../workflows/run.ts";
import { contractKey, hasPassedPlanReview, reviewPlanArtifact, type PlanDecision } from "../workflows/review-policy.ts";
import { parseExecutionContract } from "../workflows/execution-contract.ts";
import type { WorkflowDefinition } from "../workflows/types.ts";
import { stepModifiesRepo } from "../workflows/graph.ts";
import { listInflightTaskIds } from "../../runtime/sessions.ts";
import { updateTask } from "./store.ts";

export class PlanDecisionConflict extends Error {}

function assertPendingPlan(task: HarnessTask, version: number | undefined): {
  run: WorkflowRun;
  decision: PlanDecision;
  planningStepId: string;
} {
  const run = task.workflowRun;
  const policy = run?.reviewPolicy;
  const decision = run?.planDecision;
  const artifact = reviewPlanArtifact(run);
  if (!run || !policy || !decision || task.resolution || task.pausedAt ||
      run.currentStepId !== policy.gateStepId || decision.status !== "pending" ||
      decision.policyRevision !== policy.revision || decision.version !== version || artifact?.version !== version ||
      !hasPassedPlanReview(run, decision.version)) {
    throw new PlanDecisionConflict("The plan review changed. Refresh the task before deciding.");
  }
  return { run, decision, planningStepId: policy.planningStepId };
}

export function approveVersionedPlan(
  root: string, taskId: string, workflow: WorkflowDefinition, version: number | undefined, actor = "unknown", contractInput?: unknown
): Promise<HarnessTask> {
  const timestamp = new Date().toISOString();
  return updateTask(root, taskId, (task) => {
    const { run, decision } = assertPendingPlan(task, version);
    if (contractInput !== undefined || run.executionContract) {
      const step = workflow.steps[run.reviewPolicy!.implementationStepId];
      if (!run.executionPolicy || !step || !stepModifiesRepo(step)) {
        throw new PlanDecisionConflict("Execution contracts require a structured repository implementation step.");
      }
      if (actor !== "operator") throw new PlanDecisionConflict("Only the operator can approve an execution contract.");
    }
    const contract = contractInput === undefined ? run.executionContract : parseExecutionContract(contractInput);
    const advanced = run.reviewPolicy?.gateStepId === run.reviewPolicy?.implementationStepId
      ? run : advanceWorkflowStep(workflow, run).run;
    if (getCurrentStep(workflow, advanced).id !== run.reviewPolicy?.implementationStepId) {
      throw new PlanDecisionConflict("The workflow no longer leads to the planned implementation step.");
    }
    const { executionContractBaseRevision: _previousBase, ...renewed } = advanced;
    return {
      ...task,
      ...clearAgentSession(),
      workflowRun: {
        ...(contract ? renewed : advanced),
        ...(contract ? { executionContract: contract } : {}),
        planDecision: { ...decision, ...(contract ? { contractKey: contractKey(contract) } : {}), status: "approved", resolvedAt: timestamp }
      },
      approvedAt: task.approvedAt ?? timestamp,
      updatedAt: timestamp
    };
  }, { history: (_previous, next) => ({
    id: `${taskId}:plan-approved:${version ?? "unknown"}:${timestamp}`,
    eventTime: timestamp,
    actor,
    action: "plan_approved",
    outcome: "success",
    summary: "Approved the implementation plan.",
    taskId: next.id,
    taskTitle: next.title,
    ...(next.projectId ? { projectId: next.projectId } : {})
  }) });
}

export function reopenPlan(
  task: HarnessTask,
  run: WorkflowRun,
  planningStepId: string,
  feedback: string,
  author: "operator" | "system"
): HarnessTask & { workflowRun: WorkflowRun } {
  const { currentActivity: _activity, completedAt: _completed, blockedReason: _blocked, reviewRemediation: _review, ...rest } = task;
  const { planQuestion: _question, planRepairAttempts: _repairs, planReviewRevisions: _revisions,
    activeStepIds: _active, ...history } = run;
  const timestamp = new Date().toISOString();
  const planningIndex = run.completedSteps.indexOf(planningStepId);
  const completedSteps = planningIndex < 0 ? run.completedSteps : run.completedSteps.slice(0, planningIndex);
  return {
    ...rest,
    ...clearAgentSession(),
    workflowRun: { ...history, currentStepId: planningStepId, completedSteps },
    updatedAt: timestamp,
    messages: [...task.messages, {
      id: crypto.randomUUID(), author, body: feedback, createdAt: timestamp, stepId: planningStepId
    }]
  };
}

function reopenForScopeChange(
  task: HarnessTask,
  run: WorkflowRun,
  feedback: string,
  author: "operator" | "system"
): HarnessTask {
  const policy = run.reviewPolicy!;
  const pending = run.planDecision?.status === "pending" ? run.planDecision : undefined;
  return reopenPlan(task, {
    ...run,
    ...(pending ? { planDecision: {
      ...pending, status: "changes_requested", feedback, resolvedAt: new Date().toISOString()
    } } : {}),
    reviewPolicy: {
      ...policy,
      mode: "plan_and_final",
      source: author === "operator" ? "operator" : "investigation",
      revision: policy.revision + 1,
      reason: author === "operator" ? "The operator changed the task scope." : "Implementation identified a change in scope.",
      openDecision: feedback
    }
  }, policy.planningStepId, feedback, author);
}

export function requestVersionedPlanChanges(
  root: string, taskId: string, version: number | undefined, feedback: string, actor = "unknown"
): Promise<HarnessTask> {
  const text = feedback.trim();
  if (!text) throw new Error("Plan change feedback is required.");
  return updateTask(root, taskId, (task) => {
    const currentRun = task.workflowRun;
    if (reviewReworkIsPaused(task) && currentRun?.reviewPolicy && version !== undefined &&
        reviewPlanArtifact(currentRun)?.version === version) {
      return reopenForScopeChange(task, currentRun, text, "operator");
    }
    const { run, decision, planningStepId } = assertPendingPlan(task, version);
    return reopenPlan(task, {
      ...run,
      planDecision: { ...decision, status: "changes_requested", feedback: text, resolvedAt: new Date().toISOString() }
    }, planningStepId, text, "operator");
  }, {
    scopes: [...taskScopes(taskId), taskMessagesScope(taskId)],
    history: (_previous, next) => ({
      id: `${taskId}:plan-changes:${version ?? "unknown"}`,
      eventTime: next.updatedAt,
      actor,
      action: "plan_changes_requested",
      outcome: "success",
      summary: "Requested changes to the implementation plan.",
      taskId: next.id,
      taskTitle: next.title,
      ...(next.projectId ? { projectId: next.projectId } : {})
    })
  });
}

export function reopenPlanReview(
  root: string, taskId: string, decision: string, runId: string
): Promise<HarnessTask> {
  const text = decision.trim();
  if (!text) throw new Error("A changed scope requires an open decision.");
  return updateTask(root, taskId, (task) => {
    const run = task.workflowRun;
    const policy = run?.reviewPolicy;
    if (!run || !policy || task.runId !== runId || task.resolution ||
        run.currentStepId !== policy.implementationStepId) return task;
    return reopenForScopeChange(task, run, text, "system");
  }, { scopes: [...taskScopes(taskId), taskMessagesScope(taskId)] });
}

export async function updateTaskFields(
  root: string,
  taskId: string,
  updates: Partial<Pick<HarnessTask, "title" | "description" | "agent" | "effort" | "statusOverride">>
): Promise<HarnessTask> {
  return updateTask(root, taskId, (task) => {
    if (listInflightTaskIds().includes(task.id) || task.activeSteeringAttempt?.phase === "open" ||
        task.activeSteeringAttempt?.phase === "settling") {
      throw new PlanDecisionConflict("Pause the active attempt before editing the task.");
    }
    if (updates.agent !== undefined) {
      throw new Error("Per-task agent is no longer supported. Configure agents per workflow step instead.");
    }
    const updated: HarnessTask = {
      ...task,
      ...(updates.effort !== undefined ? { effort: updates.effort } : {}),
      ...(updates.statusOverride !== undefined ? { statusOverride: updates.statusOverride } : {}),
      title: updates.title?.trim() || task.title,
      description: updates.description?.trim() || task.description,
      updatedAt: new Date().toISOString()
    };
    const run = task.workflowRun;
    if (!task.resolution && run?.reviewPolicy && run.planArtifacts?.length &&
        (updated.title !== task.title || updated.description !== task.description)) {
      return reopenForScopeChange(updated, run, "Review the plan against the updated task scope.", "operator");
    }
    return updated;
  }, { scopes: [...taskScopes(taskId), taskMessagesScope(taskId)] });
}
