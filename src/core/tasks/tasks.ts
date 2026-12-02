import crypto from "node:crypto";

import { spreadDefined } from "../infra/record.ts";
import { extractTargets, homeRootForHarness } from "../paths/targets.ts";
import { EntityNotFoundError } from "./errors.ts";
import type { OperationalHistoryInput } from "./history.ts";
import { clearAgentSession } from "../agents/session.ts";
import {
  isRegisteredAgent,
  isRegisteredModelPool,
  explicitToolForStep,
  loadStageAgentOverrides,
  resolveAgentForStep,
  unregisteredAgentMessage,
  unregisteredModelPoolMessage
} from "../agents/stage-agents.ts";
import { loadAgentConfig } from "../agents/config/store.ts";
import { loadUsageSnapshots } from "../agents/config/usage-store.ts";
import { routeAgent, validatePinnedPool } from "../agents/config/optimizer.ts";
import { buildRouteRequest, enrichRouteRequest, roleCapability } from "../agents/stage-routing.ts";
import type { EnrichRouteRequestOptions } from "../agents/stage-routing.ts";
import { canApprovePlan, extractPlanFromTask } from "../prompts/plan-approval.ts";
import { canRefinePlan, rewindWorkflowForPlanRefinement } from "../prompts/plan-refinement.ts";
import {
  advanceWorkflowStep,
  createWorkflowRun,
  fastForwardToImplementStep,
  getCurrentStep,
  markStepApproved,
  routeWorkflowToImplementation,
  routeWorkflowToMergeRequest
} from "../workflows/run.ts";
import {
  applyOverrideClearing,
  isAwaitingOperator
} from "./status.ts";
import { stepIsReadOnlyInvestigation } from "../workflows/graph.ts";
import {
  assertValidWorkflowStep,
  DEFAULT_WORKFLOW_ID,
  findImplementationStepId,
  loadWorkflow,
  stepSupportsEffort
} from "../workflows/index.ts";
import { captureFromOperatorMessage } from "../../memory/auto-capture.ts";
import { requireAttachments } from "../attachments/store.ts";
import {
  taskMessagesScope,
  taskScopes
} from "../infra/state-bus.ts";
import type {
  ToolId,
  EffortLevel,
  HarnessMessage,
  HarnessTask,
  ModelPoolId,
  PmStatus,
  Resolution,
  TaskStatus
} from "../types.ts";
import { isEffortLevel } from "../types.ts";
import { isMergePending } from "./status.ts";
import { getTask, updateTask } from "./store.ts";
import { approveVersionedPlan, PlanDecisionConflict } from "./plan-decisions.ts";
import { effectiveStepNeedsApproval, isVersionedPlanStep } from "../workflows/review-policy.ts";
export { createTask } from "./create.ts";
export { updateTaskFields } from "./plan-decisions.ts";
export { deleteTask, getTask, listTasks, repointProjectTasks, updateTask, updateTaskActivity } from "./store.ts";

function now(): string {
  return new Date().toISOString();
}

function withoutStage<T>(values: Partial<Record<string, T>>, stage: string): Partial<Record<string, T>> {
  const copy = { ...values };
  delete copy[stage];
  return copy;
}

/** Backfill targets from description paths when intake omitted @-tags. */
export async function rehydrateTaskTargets(root: string, task: HarnessTask): Promise<HarnessTask> {
  if (task.targets.length > 0) return task;

  const homeRoot = homeRootForHarness(root);
  const extracted = await extractTargets(`${task.title}\n${task.description}`, {
    ...(homeRoot !== undefined ? { homeRoot } : {})
  });
  if (extracted.length === 0) return task;

  return updateTask(root, task.id, (current) => ({
    ...current,
    targets: extracted,
    updatedAt: now()
  }));
}

export async function addTaskMessage(
  root: string,
  taskId: string,
  input: Pick<HarnessMessage, "author" | "body" | "stepId"> & { attachmentIds?: string[] }
): Promise<HarnessMessage> {
  const attachments = input.attachmentIds?.length
    ? await requireAttachments(root, input.attachmentIds)
    : [];
  const message: HarnessMessage = {
    id: crypto.randomUUID(),
    author: input.author,
    body: input.body.trim(),
    createdAt: now(),
    ...(input.stepId ? { stepId: input.stepId } : {}),
    ...(attachments.length ? { attachments } : {})
  };
  if (!message.body) {
    throw new Error("Message body is required.");
  }
  await updateTask(root, taskId, (task) => ({
    ...task,
    messages: [...(task.messages ?? []), message],
    updatedAt: now()
  }), { scopes: [...taskScopes(taskId), taskMessagesScope(taskId)] });
  if (message.author === "operator") {
    const task = await getTask(root, taskId);
    if (task) void captureFromOperatorMessage(root, task, message.body).catch(() => {});
  }
  return message;
}

export async function approveTask(root: string, taskId: string, actor = "unknown"): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task) throw new EntityNotFoundError("task", taskId);
  if (!task.workflowRun) throw new Error(`Task ${taskId} has no workflow run.`);

  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  const timestamp = now();
  return updateTask(root, taskId, (current) => {
    const run = current.workflowRun!;
    const step = getCurrentStep(workflow, run);
    if (isVersionedPlanStep(run, step.id)) {
      throw new PlanDecisionConflict("This step requires a versioned plan decision.");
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

export async function preparePlanRefinementTurn(root: string, taskId: string): Promise<HarnessTask | null> {
  const task = await getTask(root, taskId);
  if (!task?.workflowRun || task.workflowRun.reviewPolicy) return null;

  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  if (!canRefinePlan(task, workflow)) return null;

  const step = getCurrentStep(workflow, task.workflowRun);
  if (
    isAwaitingOperator(task, workflow) &&
    (step.kind === "conversation" || stepIsReadOnlyInvestigation(step))
  ) {
    return task;
  }

  const rewound = rewindWorkflowForPlanRefinement(workflow, task.workflowRun);
  if (!rewound) return null;

  return updateTask(root, taskId, (current) => ({
    ...current,
    workflowRun: rewound,
    updatedAt: now()
  }));
}

export async function approvePlanForImplementation(
  root: string, taskId: string, version?: number, actor = "unknown"
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task?.workflowRun) throw new EntityNotFoundError("task", taskId);

  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  if (task.workflowRun.reviewPolicy) return approveVersionedPlan(root, taskId, workflow, version, actor);
  if (task.workflowRun.executionPolicy) {
    throw new PlanDecisionConflict(`${workflow.name} does not declare a plan review step.`);
  }
  if (!canApprovePlan(task, workflow)) {
    throw new Error("Task is not on a planning step with a plan ready for approval.");
  }

  const implementationStepId = findImplementationStepId(workflow);
  const forwarded = fastForwardToImplementStep(workflow, task.workflowRun);
  if (!forwarded || !implementationStepId || forwarded.currentStepId !== implementationStepId) {
    throw new Error("Could not advance workflow to the implementation step.");
  }

  const timestamp = now();
  const systemMessage: HarnessMessage = {
    id: crypto.randomUUID(),
    author: "system",
    body: "Operator approved the plan. Starting implementation.",
    createdAt: timestamp
  };

  const planText = extractPlanFromTask(task);
  const descriptionWithPlan =
    task.description?.includes("## Plan") || !planText
      ? task.description
      : `${task.description}\n\n## Plan\n\n${planText}`;

  return updateTask(root, taskId, (current) =>
    applyOverrideClearing(
      {
        ...current,
        description: descriptionWithPlan,
        workflowRun: forwarded,
        messages: [...(current.messages ?? []), systemMessage],
        ...clearAgentSession(),
        updatedAt: timestamp
      },
      workflow
    ),
    { history: (_previous, next) => ({
      id: `${taskId}:plan-approved:${crypto.randomUUID()}`,
      eventTime: timestamp,
      actor,
      action: "plan_approved",
      outcome: "success",
      summary: "Approved the implementation plan.",
      taskId: next.id,
      taskTitle: next.title,
      ...(next.projectId ? { projectId: next.projectId } : {})
    }) }
  );
}

export async function advanceTaskWorkflowStep(
  root: string,
  taskId: string,
  branch?: string,
  completedStepId?: string
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task?.workflowRun) throw new EntityNotFoundError("task", taskId);

  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  let { run, done } = advanceWorkflowStep(workflow, task.workflowRun, branch, completedStepId);
  if (!done) {
    const landedStep = getCurrentStep(workflow, run);
    if (landedStep.kind === "terminal") {
      const terminal = advanceWorkflowStep(workflow, run, branch, landedStep.id);
      run = terminal.run;
      done = terminal.done;
    }
  }
  const nextStep = getCurrentStep(workflow, run);
  const currentStep = getCurrentStep(workflow, task.workflowRun);
  const needsBranch =
    !branch &&
    currentStep.branch &&
    !currentStep.next &&
    currentStep.kind !== "terminal";

  if (needsBranch) {
    return updateTask(root, taskId, (current) =>
      applyOverrideClearing({ ...current, workflowRun: run, updatedAt: now() }, workflow)
    );
  }

  const terminal = done || nextStep.kind === "terminal";

  return updateTask(root, taskId, (current) => {
    // A task whose MR/PR has not landed yet is awaiting human review/merge on the
    // forge. Reaching the terminal step must not mark it completed; the merge-status
    // sweep advances it to done once the host reports the MR/PR as merged.
    const completes = terminal && !isMergePending(current);
    const completedAt = completes ? now() : current.completedAt;
    return applyOverrideClearing(
      {
        ...current,
        workflowRun: run,
        ...(completes ? { resolution: "completed" as Resolution, completedAt } : {}),
        updatedAt: now()
      },
      workflow
    );
  });
}

export async function routeTaskToImplementationStep(
  root: string,
  taskId: string,
  branch?: "changes_requested"
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task?.workflowRun) throw new EntityNotFoundError("task", taskId);

  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  const nextRun = routeWorkflowToImplementation(workflow, task.workflowRun, branch);

  return updateTask(root, taskId, (current) => {
    const {
      completedAt: _completedAt,
      blockedReason: _blockedReason,
      commitCount: _commitCount,
      pushedAt: _pushedAt,
      resolution: _resolution,
      ...rest
    } = current;
    return applyOverrideClearing({ ...rest, workflowRun: nextRun, updatedAt: now() }, workflow);
  });
}

/**
 * Reopen the create_merge_request step so its handler re-runs. Self-heals a task
 * that reached `review` without persisted merge-request metadata, where resuming
 * the review step alone can never satisfy the merge-request precondition.
 */
export async function routeTaskToMergeRequestStep(
  root: string,
  taskId: string
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task?.workflowRun) throw new EntityNotFoundError("task", taskId);

  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  const nextRun = routeWorkflowToMergeRequest(workflow, task.workflowRun);
  if (!nextRun) {
    throw new Error(`Workflow ${workflow.id} has no create_merge_request step.`);
  }

  return updateTask(root, taskId, (current) => {
    const {
      completedAt: _completedAt,
      blockedReason: _blockedReason,
      resolution: _resolution,
      ...rest
    } = current;
    return applyOverrideClearing({ ...rest, workflowRun: nextRun, updatedAt: now() }, workflow);
  });
}

export async function requeueTask(root: string, taskId: string, actor = "unknown"): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task) throw new EntityNotFoundError("task", taskId);
  if (task.workflowRun?.reviewPolicy) {
    throw new PlanDecisionConflict("Use the active plan or attempt controls for this task.");
  }
  const workflowId = task.workflowRun?.workflowId ?? DEFAULT_WORKFLOW_ID;
  const workflow = await loadWorkflow(root, workflowId);
  const requeueAttemptId = crypto.randomUUID();
  const workflowRun = { ...createWorkflowRun(workflow), requeueAttemptId };
  return updateTask(root, taskId, (current) => {
    if (
      current.workflowRun?.requeueAttemptId &&
      !current.runId && !current.startedAt && !current.completedAt && !current.blockedReason &&
      !current.pausedAt && !current.interruptedAt && !current.resolution
    ) return current;
    const {
      approvedAt: _approvedAt,
      startedAt: _startedAt,
      completedAt: _completedAt,
      blockedReason: _blockedReason,
      runId: _runId,
      reviewState: _reviewState,
      reviewRemediation: _reviewRemediation,
      workspacePath: _workspacePath,
      repoPath: _repoPath,
      branch: _branch,
      worktreeCleanedAt: _worktreeCleanedAt,
      ...rest
    } = current;
    return {
      ...rest,
      workflowRun,
      turnCount: 0,
      reviewRounds: 0,
      updatedAt: now()
    };
  }, { history: (_previous, next) => next.workflowRun?.requeueAttemptId === requeueAttemptId ? ({
    id: `${taskId}:requeued:${requeueAttemptId}`,
    eventTime: next.updatedAt,
    actor,
    action: "task_requeued",
    outcome: "success",
    summary: "Queued the task for a new attempt.",
    taskId: next.id,
    taskTitle: next.title,
    ...(next.projectId ? { projectId: next.projectId } : {})
  }) : undefined });
}

function omitTaskKeys(task: HarnessTask, keys: Array<keyof HarnessTask>): HarnessTask {
  const next = { ...task };
  for (const key of keys) {
    delete next[key];
  }
  return next;
}

export interface TaskExecutionPatch {
  blockedReason?: string | null;
  pausedAt?: string | null;
  interruptedAt?: string | null;
  resolution?: Resolution | null;
  completedAt?: string | null;
  runId?: string | null;
}

export async function patchTaskExecution(
  root: string,
  taskId: string,
  patch: TaskExecutionPatch,
  updates: Partial<HarnessTask> = {},
  options?: {
    clear?: Array<keyof HarnessTask>;
    history?: (previous: HarnessTask, next: HarnessTask) => OperationalHistoryInput | undefined;
  }
): Promise<HarnessTask> {
  const updated = await updateTask(root, taskId, (task) => {
    const merged: HarnessTask = {
      ...omitTaskKeys(task, options?.clear ?? []),
      ...spreadDefined(updates as Record<string, unknown>),
      updatedAt: now()
    };
    if (patch.blockedReason === null) delete merged.blockedReason;
    else if (patch.blockedReason !== undefined) merged.blockedReason = patch.blockedReason;
    if (patch.pausedAt === null) delete merged.pausedAt;
    else if (patch.pausedAt !== undefined) merged.pausedAt = patch.pausedAt;
    if (patch.interruptedAt === null) delete merged.interruptedAt;
    else if (patch.interruptedAt !== undefined) merged.interruptedAt = patch.interruptedAt;
    if (patch.resolution === null) delete merged.resolution;
    else if (patch.resolution !== undefined) merged.resolution = patch.resolution;
    if (patch.completedAt === null) delete merged.completedAt;
    else if (patch.completedAt !== undefined) merged.completedAt = patch.completedAt;
    if (patch.runId === null) delete merged.runId;
    else if (patch.runId !== undefined) merged.runId = patch.runId;
    return merged;
  }, { ...(options?.history ? { history: options.history } : {}) });
  if (updated.blockedReason) {
    const { captureOperationalError } = await import("../operations/error-ledger.ts");
    void captureOperationalError(root, {
      message: updated.blockedReason,
      taskId: updated.id,
      taskTitle: updated.title,
      taskSource: updated.source,
      ...(updated.runId !== undefined ? { runId: updated.runId } : {}),
      ...(updated.workflowRun?.currentStepId !== undefined
        ? { workflowStep: updated.workflowRun.currentStepId }
        : {})
    }).catch(() => {});
  }
  return updated;
}

export async function markTaskRunning(
  root: string,
  taskId: string,
  updates: Partial<HarnessTask> = {}
): Promise<HarnessTask> {
  return patchTaskExecution(
    root,
    taskId,
    { pausedAt: null, interruptedAt: null, blockedReason: null },
    { startedAt: updates.startedAt ?? now(), ...updates },
    { clear: ["currentActivity"] }
  );
}

export async function markTaskBlocked(
  root: string,
  taskId: string,
  blockedReason: string,
  updates: Partial<HarnessTask> = {}
): Promise<HarnessTask> {
  return patchTaskExecution(root, taskId, { blockedReason, pausedAt: null, interruptedAt: null }, updates, {
    clear: ["currentActivity"]
  });
}

export async function markTaskPaused(
  root: string,
  taskId: string,
  updates: Partial<HarnessTask> = {}
): Promise<HarnessTask> {
  return patchTaskExecution(
    root,
    taskId,
    {
      pausedAt: now(),
      ...(updates.blockedReason !== undefined ? { blockedReason: updates.blockedReason } : {})
    },
    updates,
    { clear: ["currentActivity"] }
  );
}

export async function markTaskInterrupted(
  root: string,
  taskId: string,
  updates: Partial<HarnessTask> = {}
): Promise<HarnessTask> {
  return patchTaskExecution(root, taskId, { interruptedAt: now() }, updates, {
    clear: ["currentActivity"]
  });
}

export async function markTaskCompleted(
  root: string,
  taskId: string,
  updates: Partial<HarnessTask> = {}
): Promise<HarnessTask> {
  const existing = await getTask(root, taskId);
  // A terminal handoff (author finish or reviewer approval) must not complete a
  // task whose MR/PR has not landed on the forge. That work is still awaiting human
  // review/merge and must resurface as operator work until the merge-status sweep
  // confirms the merge; completing it now would show done work the homepage can only
  // repair on the next hourly sweep. Withhold the completion fields so the task stays
  // unresolved; `finalizeCompletedTaskMemory` gates on resolution and skips it too.
  if (existing && isMergePending(existing)) {
    const { completedAt: _withheld, ...rest } = updates;
    return patchTaskExecution(
      root,
      taskId,
      { pausedAt: null, interruptedAt: null, blockedReason: null },
      rest,
      { clear: ["currentActivity", "completedAt"] }
    );
  }
  const timestamp = now();
  return patchTaskExecution(
    root,
    taskId,
    { resolution: "completed", completedAt: timestamp, pausedAt: null, interruptedAt: null, blockedReason: null },
    updates,
    { clear: ["currentActivity"] }
  );
}

export async function setTaskResolution(
  root: string,
  taskId: string,
  resolution: Resolution
): Promise<HarnessTask> {
  const { listAllRuns, updateRun } = await import("./runs.ts");
  const { abortInflightTurn } = await import("../../runtime/sessions.ts");
  abortInflightTurn(taskId);
  const completedAt = now();
  const runs = await listAllRuns(root);
  for (const run of runs.filter((r) => r.taskId === taskId && r.status === "running")) {
    await updateRun(root, run.id, {
      status: "paused",
      completedAt,
      blockedReason: "Task resolved by operator"
    }).catch(() => {});
  }
  return patchTaskExecution(
    root,
    taskId,
    {
      resolution,
      completedAt: now(),
      pausedAt: null,
      interruptedAt: null,
      blockedReason: null,
      runId: null
    },
    {},
    { clear: ["currentActivity"] }
  );
}

async function assertTaskStageAgentStep(
  root: string,
  task: HarnessTask,
  stage: string
): Promise<void> {
  if (!task.workflowRun) {
    throw new Error("Task has no workflow run.");
  }
  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  assertValidWorkflowStep(workflow, stage);
  const step = workflow.steps[stage]!;
  if (step.agent === "none") {
    throw new Error(`Step "${stage}" does not use an agent.`);
  }
}

export async function setTaskStageAgentOverride(
  root: string,
  taskId: string,
  stage: string,
  agent: ToolId
): Promise<HarnessTask> {
  // Eligibility follows the agent dropdown, which is built from the agent config
  // bundle — any tool it lists must be assignable here. No hardcoded allowlist.
  if (!(await isRegisteredAgent(root, agent))) {
    throw new Error(unregisteredAgentMessage(agent));
  }
  const task = await getTask(root, taskId);
  if (!task) {
    throw new EntityNotFoundError("task", taskId);
  }
  await assertTaskStageAgentStep(root, task, stage);
  return updateTask(root, taskId, (current) => ({
    ...current,
    stageAgentOverrides: { ...current.stageAgentOverrides, [stage]: agent },
    // Changing the agent is a deliberate operator intervention to work around the
    // cause of prior failures (e.g. a provider usage limit). Give the step a fresh
    // resume budget so the attempt cap doesn't permanently block recovery.
    resumeAttempts: 0,
    resumeAttemptsStepId: stage,
    updatedAt: now()
  }));
}

export async function clearTaskStageAgentOverride(
  root: string,
  taskId: string,
  stage: string
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task) {
    throw new EntityNotFoundError("task", taskId);
  }
  await assertTaskStageAgentStep(root, task, stage);
  return updateTask(root, taskId, (current) => {
    if (!current.stageAgentOverrides?.[stage]) {
      return current;
    }
    const nextOverrides = { ...current.stageAgentOverrides };
    delete nextOverrides[stage];
    const base = Object.keys(nextOverrides).length
      ? { ...current, stageAgentOverrides: nextOverrides }
      : omitTaskKeys(current, ["stageAgentOverrides"]);
    return {
      ...base,
      // Reverting to the workflow default is also a deliberate agent change; reset
      // the resume budget so the attempt cap doesn't keep the step blocked.
      resumeAttempts: 0,
      resumeAttemptsStepId: stage,
      updatedAt: now()
    };
  });
}

async function assertTaskStageEffortStep(
  root: string,
  task: HarnessTask,
  stage: string
): Promise<void> {
  if (!task.workflowRun) {
    throw new Error("Task has no workflow run.");
  }
  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  assertValidWorkflowStep(workflow, stage);
  if (!stepSupportsEffort(workflow, stage)) {
    throw new Error(`Step "${stage}" does not support effort.`);
  }
}

export async function setTaskStageEffortOverride(
  root: string,
  taskId: string,
  stage: string,
  effort: EffortLevel
): Promise<HarnessTask> {
  if (!isEffortLevel(effort)) {
    throw new Error(`Invalid effort level: ${String(effort)}`);
  }
  const task = await getTask(root, taskId);
  if (!task) {
    throw new EntityNotFoundError("task", taskId);
  }
  await assertTaskStageEffortStep(root, task, stage);
  return updateTask(root, taskId, (current) => ({
    ...current,
    stageEffortOverrides: { ...current.stageEffortOverrides, [stage]: effort },
    updatedAt: now()
  }));
}

export async function clearTaskStageEffortOverride(
  root: string,
  taskId: string,
  stage: string
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task) {
    throw new EntityNotFoundError("task", taskId);
  }
  await assertTaskStageEffortStep(root, task, stage);
  return updateTask(root, taskId, (current) => {
    if (!current.stageEffortOverrides?.[stage]) {
      return current;
    }
    const nextOverrides = { ...current.stageEffortOverrides };
    delete nextOverrides[stage];
    const base = Object.keys(nextOverrides).length
      ? { ...current, stageEffortOverrides: nextOverrides }
      : omitTaskKeys(current, ["stageEffortOverrides"]);
    return { ...base, updatedAt: now() };
  });
}

export async function setTaskStageModelPoolOverride(
  root: string,
  taskId: string,
  stage: string,
  poolId: ModelPoolId
): Promise<HarnessTask> {
  // Eligibility follows the model dropdown, filtered from the agent config
  // bundle's pools. A model pin only applies to steps that run an agent.
  if (!(await isRegisteredModelPool(root, poolId))) {
    throw new Error(unregisteredModelPoolMessage(poolId));
  }
  const task = await getTask(root, taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  await assertTaskStageAgentStep(root, task, stage);
  const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
  const [config, stageAgents] = await Promise.all([
    loadAgentConfig(root),
    loadStageAgentOverrides(root)
  ]);
  const explicitTool = explicitToolForStep(workflow, stageAgents, stage, task.stageAgentOverrides);
  const pool = config.pools.find((entry) => entry.id === poolId);
  if (!pool) throw new Error(unregisteredModelPoolMessage(poolId));
  if (explicitTool && pool.toolId !== explicitTool) {
    throw new Error(`Model pool "${poolId}" belongs to agent "${pool.toolId}", not "${explicitTool}".`);
  }
  return updateTask(root, taskId, (current) => {
    const exceptions = current.stageReasoningExceptions?.[stage]
      ? withoutStage(current.stageReasoningExceptions, stage)
      : current.stageReasoningExceptions;
    const base = exceptions && Object.keys(exceptions).length
      ? { ...current, stageReasoningExceptions: exceptions }
      : current.stageReasoningExceptions?.[stage]
        ? omitTaskKeys(current, ["stageReasoningExceptions"])
        : current;
    return {
      ...base,
      stageModelPoolOverrides: { ...current.stageModelPoolOverrides, [stage]: poolId },
      // Pinning a model is a deliberate intervention to work around the cause of
      // prior failures (e.g. an unsupported or exhausted model). Reset the resume
      // budget so the attempt cap doesn't keep the step blocked.
      resumeAttempts: 0,
      resumeAttemptsStepId: stage,
      updatedAt: now()
    };
  });
}

/** Accept a lower known reasoning class for one model pool on one task stage. */
export async function acceptTaskStageReasoningException(
  root: string,
  taskId: string,
  stage: string,
  poolId: ModelPoolId,
  runtimeEligibility?: EnrichRouteRequestOptions
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task?.workflowRun) throw new Error(`Task not found or has no workflow run: ${taskId}`);
  await assertTaskStageAgentStep(root, task, stage);
  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  const step = workflow.steps[stage];
  const [bundle, usage] = await Promise.all([
    loadAgentConfig(root),
    loadUsageSnapshots(root)
  ]);
  const preferred = await resolveAgentForStep(root, workflow.id, stage, task.stageAgentOverrides);
  if (!preferred) throw new Error(`No agent configured for workflow step "${stage}".`);
  const explicitTool = explicitToolForStep(
    workflow,
    await loadStageAgentOverrides(root),
    stage,
    task.stageAgentOverrides
  );
  const role = roleCapability(step?.agent);
  const routeRequest = await enrichRouteRequest(
    root,
    bundle,
    buildRouteRequest(role, workflow.id, step, preferred),
    undefined,
    runtimeEligibility
  );
  if (routeRequest.minimumReasoningClass !== "advanced") {
    throw new Error(`Workflow step "${stage}" does not require advanced reasoning.`);
  }
  if (routeAgent(bundle, usage, routeRequest)) {
    throw new Error("An eligible model already meets the required reasoning class.");
  }
  const pool = bundle.pools.find((candidate) => candidate.id === poolId);
  if (!pool || pool.reasoningClass !== "standard") {
    throw new Error("A reasoning exception requires a known standard-class model.");
  }
  if (explicitTool && pool.toolId !== explicitTool) {
    throw new Error(`Model pool "${poolId}" belongs to agent "${pool.toolId}", not "${explicitTool}".`);
  }
  const validation = validatePinnedPool(
    bundle, usage, { ...routeRequest, allowLowerReasoningClass: true }, pool.toolId, poolId
  );
  if (!validation.ok) {
    throw new Error(validation.detail || `Model pool "${poolId}" is not eligible for this stage.`);
  }
  return updateTask(root, taskId, (current) => ({
    ...(() => {
      const poolOverrides = withoutStage(current.stageModelPoolOverrides ?? {}, stage);
      return Object.keys(poolOverrides).length
        ? { ...current, stageModelPoolOverrides: poolOverrides }
        : current.stageModelPoolOverrides?.[stage]
          ? omitTaskKeys(current, ["stageModelPoolOverrides"])
          : current;
    })(),
    stageReasoningExceptions: {
      ...current.stageReasoningExceptions,
      [stage]: { modelPoolId: poolId, acceptedAt: now() }
    },
    resumeAttempts: 0,
    resumeAttemptsStepId: stage,
    updatedAt: now()
  }));
}

export async function clearTaskStageReasoningException(
  root: string,
  taskId: string,
  stage: string
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  await assertTaskStageAgentStep(root, task, stage);
  return updateTask(root, taskId, (current) => {
    if (!current.stageReasoningExceptions?.[stage]) return current;
    const exceptions = withoutStage(current.stageReasoningExceptions, stage);
    const base = Object.keys(exceptions).length
      ? { ...current, stageReasoningExceptions: exceptions }
      : omitTaskKeys(current, ["stageReasoningExceptions"]);
    return {
      ...base,
      resumeAttempts: 0,
      resumeAttemptsStepId: stage,
      updatedAt: now()
    };
  });
}

export async function clearTaskStageModelPoolOverride(
  root: string,
  taskId: string,
  stage: string
): Promise<HarnessTask> {
  const task = await getTask(root, taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  await assertTaskStageAgentStep(root, task, stage);
  return updateTask(root, taskId, (current) => {
    if (!current.stageModelPoolOverrides?.[stage]) {
      return current;
    }
    const nextOverrides = { ...current.stageModelPoolOverrides };
    delete nextOverrides[stage];
    const base = Object.keys(nextOverrides).length
      ? { ...current, stageModelPoolOverrides: nextOverrides }
      : omitTaskKeys(current, ["stageModelPoolOverrides"]);
    return {
      ...base,
      // Reverting to the optimizer default is also a deliberate change; reset the
      // resume budget so the attempt cap doesn't keep the step blocked.
      resumeAttempts: 0,
      resumeAttemptsStepId: stage,
      updatedAt: now()
    };
  });
}

export async function setPmStatusOverride(
  root: string,
  taskId: string,
  value: PmStatus
): Promise<HarnessTask> {
  if (value === "done") {
    return setTaskResolution(root, taskId, "completed");
  }
  return updateTask(root, taskId, (task) => ({
    ...task,
    statusOverride: { value, setAt: now() },
    updatedAt: now()
  }));
}

/** @deprecated Use patchTaskExecution / markTask* helpers. */
export async function setTaskStatus(
  root: string,
  taskId: string,
  status: TaskStatus,
  updates: Partial<HarnessTask> = {},
  options?: { clear?: Array<keyof HarnessTask> }
): Promise<HarnessTask> {
  switch (status) {
    case "running":
      return markTaskRunning(root, taskId, updates);
    case "blocked":
      return markTaskBlocked(root, taskId, updates.blockedReason ?? "Blocked", updates);
    case "paused":
      return markTaskPaused(root, taskId, updates);
    case "interrupted":
      return markTaskInterrupted(root, taskId, updates);
    case "completed":
    case "cancelled":
      return setTaskResolution(root, taskId, status === "completed" ? "completed" : "cancelled");
    default:
      return patchTaskExecution(root, taskId, {}, updates, options);
  }
}

export async function cancelTask(root: string, taskId: string): Promise<HarnessTask> {
  return setTaskResolution(root, taskId, "cancelled");
}

export async function pauseTask(
  root: string,
  taskId: string,
  updates: Partial<HarnessTask> = {}
): Promise<HarnessTask> {
  return markTaskPaused(root, taskId, updates);
}
