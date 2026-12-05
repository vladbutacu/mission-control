import { writeFile } from "node:fs/promises";
import path from "node:path";

import { ensureDir } from "../core/infra/fs.ts";
import { runHooks } from "../core/review/hooks.ts";
import { claimRunForTask, listAllRuns, updateRun } from "../core/tasks/runs.ts";
import { resolveRunIdentityFromRouting } from "../core/agents/config/run-identity.ts";
import { EntityNotFoundError } from "../core/tasks/errors.ts";
import { HEARTBEAT_INTERVAL_MS } from "../core/tasks/activity.ts";
import {
  prepareStepWorkspace
} from "../core/worktrees/worktrees.ts";
import {
  advanceTaskWorkflowStep,
  getTask,
  markTaskBlocked,
  markTaskCompleted,
  patchTaskExecution,
  updateTask,
  updateTaskActivity
} from "../core/tasks/tasks.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import { resolveStepExtensions } from "../core/agents/extensions/launch.ts";
import {
  formatStepNoRouteMessage,
  resolveAgentForStep,
  resolveStepRouting,
  type ResolvedRouting
} from "../core/agents/stage-agents.ts";
import { getCurrentStep } from "../core/workflows/run.ts";
import {
  getStep,
  loadWorkflow
} from "../core/workflows/index.ts";
import type { HarnessTask, ToolId } from "../core/types.ts";
import { createRunnerForRouting } from "../runners/index.ts";
import type { AgentActivity, AgentRunner } from "../runners/types.ts";
import { isDeletingTask, trackTaskExecution, withTaskExecution } from "../runtime/task-execution.ts";
import { clearInflightTurn, registerInflightTurn } from "../runtime/sessions.ts";
import { captureLessonFromReply } from "../memory/auto-capture.ts";
import { runTaskTurn } from "./processor.ts";
import { finalizeCompletedTaskMemory, completeAgentTurn } from "./turn-completion.ts";
import { acquireStateWriteLease, runInStateWriteContext, withStateWriteLease } from "../core/backup/coordination.ts";
import {
  now,
  type AdvanceAuthorTurnContext,
  type ProcessOptions,
  type RunTurnInternal,
  type TurnSummary
} from "./types.ts";
import { currentStepNeedsApproval } from "../core/workflows/run.ts";
import { isWorkflowPlanningStep, usesStructuredExecution } from "../core/workflows/review-policy.ts";
import { stepModifiesRepo } from "../core/workflows/graph.ts";
import { finishSteeringAttempt } from "../runtime/steering.ts";
import { buildSteeringPrompt, hasSteeringFollowup, matchesPreparedPlan } from "./steering-result.ts";
import { inspectAuthorAttempt } from "./author-attempt.ts";
import { routingDecisionForTurn } from "./turn-routing.ts";
import { inspectStepRoutingDecision } from "../core/runs/routing-inspect.ts";
import { observeProviderCondition } from "../core/agents/provider-conditions.ts";

export class AgentCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentCapacityError";
  }
}

export async function requireStepAgent(
  root: string,
  task: HarnessTask,
  stepId: string,
  runner?: AgentRunner,
  installedToolIds?: Set<ToolId>
): Promise<ResolvedRouting> {
  if (!task.workflowRun) {
    throw new Error(`Task ${task.id} has no workflow run.`);
  }
  const runtimeEligibility = installedToolIds
    ? { installedToolIds }
    : runner ? { installedToolIds: new Set([runner.agent]) } : undefined;
  const routing = await resolveStepRouting(
    root,
    task.workflowRun.workflowId,
    stepId,
    task.stageAgentOverrides,
    task.stageModelPoolOverrides,
    undefined,
    task.agentSessionId && task.agentSessionAgent && task.agentSessionModelPool
      ? { agent: task.agentSessionAgent, modelPoolId: task.agentSessionModelPool }
      : undefined,
    task.stageReasoningExceptions,
    task,
    runtimeEligibility
  );
  if (!routing) {
    const preferred = await resolveAgentForStep(
      root,
      task.workflowRun.workflowId,
      stepId,
      task.stageAgentOverrides
    );
    if (!preferred) {
      throw new Error(`No agent configured for workflow step "${stepId}".`);
    }
    try {
      const view = await inspectStepRoutingDecision(root, task, stepId, runtimeEligibility);
      if (view?.blocked) {
        const evidenceAt = now();
        await observeProviderCondition(root, {
          scope: { kind: "stage", toolId: preferred, taskId: task.id, stageId: stepId },
          reason: "stage-blocked",
          evidenceAt,
          severity: "critical",
          summary: view.blocked.reason,
          affectedStages: [stepId],
          suggestedAction: {
            kind: task.stageModelPoolOverrides?.[stepId] ? "clear-pin" : "inspect-alternatives",
            label: task.stageModelPoolOverrides?.[stepId] ? "Review model pin" : "Inspect alternatives"
          },
          taskTitle: task.title,
          alternatives: view.blocked.alternatives
        });
      }
    } catch (error) {
      console.warn("blocked route warning could not be recorded", error instanceof Error ? error.message : String(error));
    }
    throw new AgentCapacityError(
      await formatStepNoRouteMessage(
        root,
        task.workflowRun.workflowId,
        stepId,
        task.stageAgentOverrides,
        task.stageModelPoolOverrides,
        task,
        runtimeEligibility
      )
    );
  }
  return routing;
}

export async function resolveTurnAgent(
  root: string,
  task: HarnessTask,
  stepId: string,
  runner?: AgentRunner,
  installedToolIds?: Set<ToolId>
): Promise<ResolvedRouting | TurnSummary> {
  try {
    return await requireStepAgent(root, task, stepId, runner, installedToolIds);
  } catch (error) {
    if (error instanceof AgentCapacityError) {
      await markTaskBlocked(root, task.id, error.message);
      return { runId: task.runId ?? task.id, execution: "blocked" };
    }
    throw error;
  }
}

export async function executeAgentTurn(root: string, internal: RunTurnInternal): Promise<TurnSummary | null> {
  return withTaskExecution(root, internal.task.id, () => launchAgentTurn(root, internal));
}

async function launchAgentTurn(root: string, internal: RunTurnInternal): Promise<TurnSummary | null> {
  const { task, workspace, resolvedRunner, options, step } = internal;
  const startedAt = now();
  const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);

  const structured = usesStructuredExecution(task.workflowRun);
  const continuing = structured && hasSteeringFollowup(task);
  const previous = continuing
    ? (await listAllRuns(root)).find(({ id }) => id === task.activeSteeringAttempt?.runId)
    : undefined;
  let authorBaseline = previous?.authorBaseline;
  if (structured && !authorBaseline && workspace.isRepo && !internal.reviewer && stepModifiesRepo(step)) {
    try {
      authorBaseline = await inspectAuthorAttempt(workspace);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const blocked = await markTaskBlocked(root, task.id, reason);
      return { runId: task.runId ?? task.id, execution: deriveExecution(blocked) };
    }
  }
  const prompt = structured ? await buildSteeringPrompt(root, internal) : internal.prompt;
  const resolvedIdentity = await resolveRunIdentityFromRouting(root, internal.agent, internal.modelPoolId);
  const routingDecision = await routingDecisionForTurn(root, internal);

  if (isDeletingTask(root, task.id) || !await getTask(root, task.id)) return null;
  const run = await claimRunForTask(root, {
    taskId: task.id,
    taskTitle: task.title,
    ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
    agent: internal.agent,
    status: "running",
    startedAt,
    artifacts: ["prompt.md", "log.txt"],
    modelPoolId: internal.modelPoolId,
    stepId: step.id,
    ...(authorBaseline ? { authorBaseline } : {}),
    ...(internal.reviewer?.revision ? { reviewTargetRevision: internal.reviewer.revision } : {}),
    ...(resolvedIdentity ? { resolvedIdentity } : {}),
    ...(routingDecision ? { routingDecision } : {})
  });
  if (!run) return null;

  const launched = await updateTask(root, task.id, (current) => {
    const active = current.workflowRun;
    if (structured && (!active || current.resolution || current.pausedAt || current.interruptedAt ||
        active.currentStepId !== step.id || currentStepNeedsApproval(workflow, active) ||
        !matchesPreparedPlan(task.workflowRun, active) ||
        (current.activeSteeringAttempt?.stepId === step.id && current.activeSteeringAttempt.phase === "settling"))) {
      return current;
    }
    return {
      ...current,
      startedAt: current.startedAt ?? startedAt,
      updatedAt: startedAt,
      runId: run.id,
      agent: internal.agent,
      lastProgressAt: startedAt,
      currentActivity: "starting up",
      ...(structured ? { activeSteeringAttempt: {
        stepId: step.id, runId: run.id, phase: "open",
        followups: continuing ? (current.activeSteeringAttempt?.followups ?? 0) + 1 : 0,
        // The retry keeps the reason it was queued for, so the operator can read it.
        ...(continuing && current.activeSteeringAttempt?.repairReason
          ? { repairReason: current.activeSteeringAttempt.repairReason } : {})
      } } : {})
    };
  });
  if (launched.runId !== run.id) {
    await updateRun(root, run.id, { status: "interrupted", completedAt: now(), blockedReason: "The workflow changed before dispatch." });
    return null;
  }

  const runDir = path.join(root, "data", "runs", run.id);
  await ensureDir(root, runDir);
  const logPath = path.join(runDir, "log.txt");
  await writeFile(path.join(runDir, "prompt.md"), prompt, "utf8");
  await writeFile(logPath, "", "utf8");

  const extensionLaunch = await resolveStepExtensions({
    root,
    toolId: internal.agent,
    step: internal.step,
    cwd: workspace.cwd
  });
  const launchInternal: RunTurnInternal = {
    ...internal,
    prompt,
    enabledExtensionIds: extensionLaunch.enabledIds,
    extensionEntries: extensionLaunch.entries
  };

  const hookBlockStart = structured && (internal.reviewer || isWorkflowPlanningStep(step, task.workflowRun))
    ? null : await runHooks(workspace.cwd, "on_turn_start", {
    task: { id: task.id, title: task.title, description: task.description, agent: internal.agent },
    runId: run.id,
    prompt,
    workspace: { cwd: workspace.cwd, isRepo: workspace.isRepo }
  });
  if (hookBlockStart) {
    if (structured) await finishSteeringAttempt(root, task.id, run.id);
    await updateRun(root, run.id, { status: "blocked", completedAt: now(), blockedReason: hookBlockStart.reason });
    const blocked = await markTaskBlocked(root, task.id, hookBlockStart.reason, {
      completedAt: now(),
      runId: run.id
    });
    return { runId: run.id, execution: deriveExecution(blocked) };
  }

  const current = structured ? await getTask(root, task.id) : launched;
  if (isDeletingTask(root, task.id) || !current || (structured && (current.runId !== run.id || current.resolution ||
      current.workflowRun?.currentStepId !== step.id || currentStepNeedsApproval(workflow, current.workflowRun) ||
      !matchesPreparedPlan(task.workflowRun, current.workflowRun)))) {
    await updateRun(root, run.id, { status: "interrupted", completedAt: now(), blockedReason: "The workflow changed before dispatch." });
    if (structured && current) await finishSteeringAttempt(root, task.id, run.id);
    return null;
  }
  const releaseTurnLease = await acquireStateWriteLease(root, `agent turn ${task.id}`);
  const finishExecution = trackTaskExecution(root, task.id);
  registerInflightTurn(task.id, resolvedRunner, run.id);

  let sessionPersisted = false;
  const onSessionId = (sessionId: string): void => {
    if (sessionPersisted) return;
    sessionPersisted = true;
    void withStateWriteLease(root, "agent session update", () =>
      updateTask(root, task.id, (latest) => latest.runId !== run.id ? latest : {
        ...latest,
        agentSessionId: sessionId,
        updatedAt: now()
      })
    ).catch(() => {});
  };

  let latestActivity: AgentActivity = { label: "starting up", at: startedAt };
  let flushedAt = startedAt;
  const flushActivity = (): void => {
    if (latestActivity.at === flushedAt) return;
    flushedAt = latestActivity.at;
    void withStateWriteLease(root, "agent activity heartbeat", () =>
      updateTaskActivity(root, task.id, {
        lastProgressAt: latestActivity.at,
        currentActivity: latestActivity.label
      })
    ).catch(() => {});
  };
  const onActivity = (activity: AgentActivity): void => {
    latestActivity = activity;
  };
  const heartbeat = setInterval(flushActivity, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  const completion = runInStateWriteContext(root, releaseTurnLease, () => completeAgentTurn({
    root,
    internal: launchInternal,
    workflow,
    run,
    runDir,
    logPath,
    resolvedRunner,
    heartbeat,
    onActivity,
    onSessionId
  }));

  const handledCompletion = options?.wait ? completion : completion.catch(async (err) => {
    const reason = err instanceof Error ? err.message : String(err);
    await updateRun(root, run.id, {
      status: "blocked",
      completedAt: now(),
      blockedReason: reason
    }).catch((updateErr) => {
      if (updateErr instanceof EntityNotFoundError) return;
      throw updateErr;
    });
    await markTaskBlocked(root, task.id, reason, {
      completedAt: now(),
      runId: run.id
    }).catch((updateErr) => {
      if (updateErr instanceof EntityNotFoundError) return;
      throw updateErr;
    });
  });
  const settledCompletion = handledCompletion.finally(async () => {
    clearInflightTurn(task.id, run.id);
    clearInterval(heartbeat);
    try {
      if (structured && await getTask(root, task.id)) await finishSteeringAttempt(root, task.id, run.id);
    } finally {
      try {
        await releaseTurnLease();
      } finally {
        finishExecution();
      }
    }
  });

  if (options?.wait) {
    return settledCompletion.then((summary) => summary ?? null);
  }

  void settledCompletion.catch(() => {});
  return { runId: run.id, execution: "running" };
}

export async function scheduleAuthorRerun(
  root: string,
  taskId: string,
  prompt: string,
  options?: ProcessOptions,
  stepId?: string,
  meta?: { checksRemediation?: { round: number } }
): Promise<TurnSummary> {
  const task = (await getTask(root, taskId))!;
  const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
  const step = getStep(workflow, stepId ?? task.workflowRun!.currentStepId);
  const workspace = await prepareStepWorkspace(task, step, { harnessRoot: root });
  const agentResult = await resolveTurnAgent(root, task, step.id, options?.runner, options?.installedToolIds);
  if ("execution" in agentResult) return agentResult;
  const routing = agentResult;
  const resolvedRunner =
    options?.runner ??
    (await createRunnerForRouting(root, routing, {
      ...(usesStructuredExecution(task.workflowRun) ? { interactive: false } : {}),
      stepContext: {
        stepKind: step.kind,
        reviewer: false,
        checksRemediation: Boolean(meta?.checksRemediation)
      }
    }));
  const turn = await executeAgentTurn(root, {
    task,
    prompt,
    agent: routing.toolId,
    modelPoolId: routing.modelPoolId,
    supportsEffort: routing.supportsEffort,
    ...(routing.effectiveEffort ? { effectiveEffort: routing.effectiveEffort } : {}),
    workspace,
    resolvedRunner,
    ...(options !== undefined ? { options } : {}),
    turnNumber: (task.turnCount ?? 0) + 1,
    isFirstTurn: false,
    step,
    ...(meta?.checksRemediation !== undefined ? { checksRemediation: meta.checksRemediation } : {})
  });
  return turn ?? { runId: task.runId ?? task.id, execution: "running" };
}

export async function advanceAuthorTurnWorkflow(
  root: string,
  context: AdvanceAuthorTurnContext
): Promise<TurnSummary> {
  const {
    task,
    workflow,
    run,
    replyBody,
    options,
    baseUpdates,
    runId,
    completedAt,
    statusClear = [],
    advancedTask
  } = context;

  const advanced = advancedTask ?? await advanceTaskWorkflowStep(root, task.id);
  const nextStep = getCurrentStep(workflow, advanced.workflowRun!);

  if (nextStep.kind === "create_merge_request") {
    if (options?.replayExternalSteps) {
      await updateTask(root, task.id, (current) => ({
        ...current,
        mergeRequest: { provider: "github", url: "https://replay.invalid/merge-request/1", number: 1, state: "open" },
        updatedAt: now()
      }));
      await advanceTaskWorkflowStep(root, task.id);
      const afterMergeRequest = await getTask(root, task.id);
      if (afterMergeRequest?.workflowRun && getCurrentStep(workflow, afterMergeRequest.workflowRun).kind === "resolve_conflicts") {
        await advanceTaskWorkflowStep(root, task.id);
      }
      const updated = await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates);
      return { runId, execution: deriveExecution(updated) };
    }
    await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates);
    const chained = await runTaskTurn(root, task.id, { ...options, wait: options?.wait ?? true });
    void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
    if (chained) {
      const refreshed = (await getTask(root, task.id))!;
      const chainedStep = refreshed.workflowRun
        ? getStep(workflow, refreshed.workflowRun.currentStepId)
        : null;
      const hasMergeRequestForReview = Boolean(refreshed.mergeRequest);
      if (
        chainedStep?.kind === "review" &&
        hasMergeRequestForReview
      ) {
        await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates);
        return scheduleReviewerTurn(root, task.id, options);
      }
      return chained;
    }

    const refreshed = (await getTask(root, task.id))!;
    return { runId, execution: deriveExecution(refreshed) };
  }

  if (nextStep.kind === "review") {
    const refreshed = (await getTask(root, task.id))!;
    const hasMergeRequestForReview = Boolean(refreshed.mergeRequest);
    if (!hasMergeRequestForReview) {
      void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
      const updated = await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates);
      return { runId, execution: deriveExecution(updated) };
    }
    await patchTaskExecution(root, task.id, { blockedReason: null }, baseUpdates);
    void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
    return scheduleReviewerTurn(root, task.id, options);
  }

  const updated =
    nextStep.kind === "terminal"
      ? await markTaskCompleted(root, task.id, { ...baseUpdates, completedAt })
      : await patchTaskExecution(
          root,
          task.id,
          { blockedReason: null },
          baseUpdates,
          { clear: ["completedAt", ...statusClear.filter((key) => key !== "completedAt")] }
        );
  void captureLessonFromReply(root, task, run, replyBody).catch(() => {});
  if (nextStep.kind === "terminal") {
    void finalizeCompletedTaskMemory(root, task.id, replyBody);
  }
  return { runId, execution: deriveExecution(updated) };
}

export async function scheduleReviewerTurn(
  root: string,
  taskId: string,
  options: ProcessOptions | undefined
): Promise<TurnSummary> {
  const task = (await getTask(root, taskId))!;
  const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
  const step = getCurrentStep(workflow, task.workflowRun!);
  if (step.kind !== "review" && step.next) {
    await advanceTaskWorkflowStep(root, taskId);
  }
  const turn = await runTaskTurn(root, taskId, {
    ...(options ?? {}),
    ...(options?.wait !== undefined ? { wait: options.wait } : {})
  });
  const refreshed = await getTask(root, taskId);
  return (
    turn ?? {
      runId: task.runId ?? task.id,
      execution: deriveExecution(refreshed ?? task)
    }
  );
}
