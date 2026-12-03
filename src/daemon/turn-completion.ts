import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";


import { runHooks } from "../core/review/hooks.ts";
import { updateRun } from "../core/tasks/runs.ts";
import { appendRunEvent, type RunEventInput } from "../core/runs/events.ts";
import { isLiveRunner } from "../runners/types.ts";
import {
  formatReviewRemediation,
  parseReviewerVerdict
} from "../core/review/code-review.ts";
import {
  addTaskMessage,
  advanceTaskWorkflowStep,
  getTask,
  markTaskBlocked,
  markTaskCompleted,
  markTaskRunning,
  markTaskPaused,
  patchTaskExecution,
  routeTaskToImplementationStep,
  updateTask
} from "../core/tasks/tasks.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import {
  agentSessionFromTurn,
  canResumeAgentSession,
  clearAgentSession,
  hashStableInstructions
} from "../core/agents/session.ts";
import { sanitizeAgentMessageBody } from "../core/agents/output.ts";
import { classifyProviderFailure, inferAgentFailureReason } from "../core/agents/provider-failure.ts";
import { loadAgentConfig } from "../core/agents/config/store.ts";
import { routeAgent } from "../core/agents/config/optimizer.ts";
import { loadUsageSnapshots } from "../core/agents/config/usage-store.ts";
import { isWorkflowPlanningStep, usesStructuredExecution } from "../core/workflows/review-policy.ts";
import {
  findRepoRemediationStepId,
  getStep,
  stepModifiesRepo,
  stepIsReadOnlyInvestigation,
  stepRunnerMode,
  type WorkflowDefinition
} from "../core/workflows/index.ts";
import type { HarnessMessage, HarnessRun, HarnessTask } from "../core/types.ts";
import type { AgentActivity, AgentRunner } from "../runners/types.ts";
import { isDeletingTask } from "../runtime/task-execution.ts";
import { abortInflightTurn, clearInflightTurn } from "../runtime/sessions.ts";
import { captureTaskCompletion } from "../memory/auto-capture.ts";
import { clearRuntimePoolExhaustion, markPoolExhaustedFromFailure } from "../core/agents/config/usage-store.ts";
import {
  observeProviderCondition,
  resolveProviderCondition
} from "../core/agents/provider-conditions.ts";
import { completePlanningTurn } from "./planning-completion.ts";
import { advanceWorkflowStep, currentStepNeedsApproval } from "../core/workflows/run.ts";
import { sealSteeringAttempt } from "../runtime/steering.ts";
import { resolveSteeringOutcome, type StructuredTurnOutcome } from "./structured-outcome.ts";
import {
  finishScopeChange, recordStoppedAuthorEffect, repairStructuredAttempt, requireSteeringReceipts, saveSteeringReceipts
} from "./steering-completion.ts";
import { scheduleAuthorRerun } from "./agent-turn.ts";
import { now, type RunTurnInternal, type TurnSummary } from "./types.ts";
import { markMergeRequestReadyAtHandoff } from "./forge-handoff.ts";
import { completeAuthorTurn } from "./author-completion.ts";
import { assertPublishedRevision } from "./author-attempt.ts";
import { matchesPreparedPlan } from "./steering-result.ts";

const STRUCTURED_TURN_TIMEOUT_MS = 30 * 60_000;

function turnResult(runId: string, task: HarnessTask): TurnSummary {
  return { runId, execution: deriveExecution(task) };
}

function conditionReasonLabel(reason: string): string {
  switch (reason) {
    case "credits-exhausted": return "provider quota is exhausted";
    case "rate-limited": return "provider is rate limiting requests";
    case "authentication-failed": return "provider authentication failed";
    case "missing-executable": return "the tool executable could not be found";
    case "execution-mode-unsupported": return "the tool cannot enforce this stage's execution mode";
    default: return "the provider reported a failure";
  }
}

async function recordProviderTurnCondition(
  root: string,
  internal: RunTurnInternal,
  run: HarnessRun,
  failureText: string,
  completedAt: string
): Promise<void> {
  const failure = classifyProviderFailure(failureText);
  if (!failure) return;
  const poolScoped = failure.reason === "credits-exhausted" || failure.reason === "rate-limited";
  await observeProviderCondition(root, {
    scope: poolScoped
      ? { kind: "pool", toolId: internal.agent, modelPoolId: internal.modelPoolId, taskId: internal.task.id }
      : { kind: failure.reason === "execution-mode-unsupported" ? "stage" : "tool", toolId: internal.agent,
          taskId: internal.task.id,
          ...(failure.reason === "execution-mode-unsupported" ? { stageId: internal.step.id } : {}) },
    reason: failure.reason,
    evidenceAt: completedAt,
    severity: failure.reason === "credits-exhausted" || failure.reason === "missing-executable" ? "critical" : "warning",
    summary: `${internal.agent} ${conditionReasonLabel(failure.reason)}${poolScoped ? ` for ${internal.modelPoolId}` : ""}.`,
    affectedStages: [internal.step.id],
    suggestedAction: failure.reason === "credits-exhausted" || failure.reason === "rate-limited"
      ? { kind: "refresh-usage", label: "Refresh usage" }
      : failure.reason === "execution-mode-unsupported"
        ? { kind: "inspect-alternatives", label: "Inspect alternatives" }
        : { kind: "probe-tool", label: "Retry tool probe" },
    ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
    taskTitle: internal.task.title,
    runId: run.id
  });
}

async function resolveRecoveredProviderTurnConditions(
  root: string,
  internal: RunTurnInternal,
  completedAt: string
): Promise<void> {
  const preferredTool = internal.routingContext?.routing.preferred ?? internal.agent;
  await Promise.all([
    resolveProviderCondition(root, { kind: "pool", toolId: internal.agent, modelPoolId: internal.modelPoolId }, "credits-exhausted", completedAt),
    resolveProviderCondition(root, { kind: "pool", toolId: internal.agent, modelPoolId: internal.modelPoolId }, "rate-limited", completedAt),
    resolveProviderCondition(root, { kind: "tool", toolId: internal.agent }, "authentication-failed", completedAt),
    resolveProviderCondition(root, { kind: "tool", toolId: internal.agent }, "missing-executable", completedAt),
    resolveProviderCondition(root, { kind: "stage", toolId: internal.agent, taskId: internal.task.id, stageId: internal.step.id }, "execution-mode-unsupported", completedAt),
    resolveProviderCondition(root, { kind: "stage", toolId: preferredTool, taskId: internal.task.id, stageId: internal.step.id }, "stage-blocked", completedAt)
  ]);
  await clearRuntimePoolExhaustion(root, internal.agent, internal.modelPoolId);
}

async function recordSuccessfulFallback(root: string, internal: RunTurnInternal, run: HarnessRun, completedAt: string): Promise<void> {
  const context = internal.routingContext;
  if (context?.routing.source !== "optimizer-fallback") return;
  const [bundle, usage] = await Promise.all([loadAgentConfig(root), loadUsageSnapshots(root)]);
  const rejected = context.explanation?.rejected ?? [];
  const modeRejected = rejected.filter((candidate) => candidate.reason === "unsupported-mode");
  let skippedToolId: string | undefined;
  let modeWasCause = false;
  if (modeRejected.length) {
    const { executionMode: _executionMode, ...withoutExecutionMode } = context.routeRequest;
    const hypothetical = routeAgent(bundle, usage, withoutExecutionMode);
    const wouldHaveWon = modeRejected.find((candidate) =>
      candidate.toolId === hypothetical?.toolId && candidate.modelPoolId === hypothetical?.modelPoolId
    );
    if (wouldHaveWon) {
      skippedToolId = wouldHaveWon.toolId;
      modeWasCause = true;
    }
  }
  if (!skippedToolId) {
    const preferredTool = bundle.tools.find((tool) => tool.id === context.routing.preferred);
    const actionableReasons = new Set(["quota-exhausted", "not-installed", "missing-reasoning-class", "effort-mismatch"]);
    if (preferredTool?.enabled && rejected.some((candidate) =>
      candidate.toolId === preferredTool.id && actionableReasons.has(candidate.reason)
    )) skippedToolId = preferredTool.id;
  }
  if (!skippedToolId) return;
  const skipped = bundle.tools.find((tool) => tool.id === skippedToolId)?.displayName ?? skippedToolId;
  const selected = bundle.tools.find((tool) => tool.id === context.routing.toolId)?.displayName ?? internal.agent;
  const detail = modeWasCause
    ? `could not enforce the required mode for ${internal.step.id}`
    : `could not qualify for ${internal.step.id}`;
  const scope = { kind: "stage" as const, toolId: skippedToolId, taskId: internal.task.id, stageId: internal.step.id };
  await observeProviderCondition(root, {
    scope,
    reason: "preferred-tool-skipped",
    evidenceAt: completedAt,
    severity: "info",
    summary: `${skipped} ${detail}. ${selected} ran this step.`,
    affectedStages: [internal.step.id],
    suggestedAction: { kind: "inspect-alternatives", label: "Inspect alternatives" },
    taskTitle: internal.task.title,
    runId: run.id
  });
  await resolveProviderCondition(root, scope, "preferred-tool-skipped", completedAt);
  await resolveProviderCondition(root, scope, "stage-blocked", completedAt);
}

export async function finalizeCompletedTaskMemory(root: string, taskId: string, replyBody: string): Promise<void> {
  try {
    const task = await getTask(root, taskId);
    if (!task || task.resolution !== "completed") return;
    await captureTaskCompletion(root, task, replyBody);
  } catch {
    /* memory capture must never block workflow advancement */
  }
}

export interface CompleteAgentTurnParams {
  root: string;
  internal: RunTurnInternal;
  workflow: WorkflowDefinition;
  run: HarnessRun;
  runDir: string;
  logPath: string;
  resolvedRunner: AgentRunner;
  heartbeat: ReturnType<typeof setInterval>;
  onActivity: (activity: AgentActivity) => void;
  onSessionId: (sessionId: string) => void;
}

// ponytail: a run torn down mid-turn (test teardown, concurrent removal) makes late
// log/event appends reject ENOENT. Dropping those chunks is correct, nothing reads them.
// Swallow ENOENT only; every other error still rejects the chain.
export async function tolerateMissingRun<T>(pending: Promise<T>): Promise<T | undefined> {
  try {
    return await pending;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export async function completeAgentTurn(params: CompleteAgentTurnParams): Promise<TurnSummary> {
  const { root, internal, workflow, run, runDir, logPath, resolvedRunner, heartbeat, onActivity, onSessionId } = params;
  const { task, prompt, workspace, options, turnNumber, step } = internal;
  const structured = usesStructuredExecution(task.workflowRun);
  const planning = structured ? isWorkflowPlanningStep(step, task.workflowRun) : Boolean(internal.conversation || stepIsReadOnlyInvestigation(step));

  let logWrite = Promise.resolve();
  const onOutput = (chunk: string) => {
    logWrite = logWrite.then(() => tolerateMissingRun(appendFile(logPath, chunk, "utf8")));
  };

  let eventWrite: Promise<unknown> = Promise.resolve();
  const onEvent = (input: RunEventInput) => {
    eventWrite = eventWrite.then(() => tolerateMissingRun(appendRunEvent(root, run.id, input)));
  };

  const effort = internal.effectiveEffort;
  const { effort: _taskEffort, ...taskWithoutEffort } = task;
  const launchEffort = internal.supportsEffort ? effort : undefined;
  const runnerTask: HarnessTask = launchEffort ? { ...task, effort: launchEffort } : taskWithoutEffort;

  if (effort) {
    await updateRun(root, run.id, { effort });
  }

  const stableHash = hashStableInstructions(prompt);
  const sessionContext = {
    agent: internal.agent,
    modelPool: internal.modelPoolId,
    conversation: Boolean(internal.conversation),
    stableHash
  };
  const sessionId =
    internal.reviewer || !canResumeAgentSession(task, sessionContext)
      ? undefined
      : task.agentSessionId;

  // Live (persistent-stdin) execution is limited to authoring/conversation
  // steps on capable runners; review/checks/remediation stay batch for V1.
  const liveStep = !internal.reviewer && (step.kind === "agent_turn" || step.kind === "conversation");
  const live = liveStep && isLiveRunner(resolvedRunner);

  const nativeArtifactTurn = structured && !workspace.isRepo && !stepModifiesRepo(step);
  const runnerMode = structured && (internal.reviewer || planning || nativeArtifactTurn) ? "plan" : stepRunnerMode(step);
  const beforeLaunch = structured ? await getTask(root, task.id) : task;
  const currentAttempt = beforeLaunch?.activeSteeringAttempt;
  const stopRequested = structured && (currentAttempt?.pauseRequestedAt || currentAttempt?.scopeChange);
  const stopBeforeLaunch = isDeletingTask(root, task.id) || (structured && (!beforeLaunch?.workflowRun || beforeLaunch.resolution ||
    currentAttempt?.runId !== run.id || currentAttempt.pauseRequestedAt || currentAttempt.scopeChange ||
    beforeLaunch.workflowRun.currentStepId !== step.id || currentStepNeedsApproval(workflow, beforeLaunch.workflowRun) ||
    !matchesPreparedPlan(task.workflowRun, beforeLaunch.workflowRun)));
  let timedOut = false;
  const providerTimeout = structured && !stopBeforeLaunch ? setTimeout(() => {
    timedOut = true;
    abortInflightTurn(task.id, run.id, true);
  }, options?.attemptTimeoutMs ?? STRUCTURED_TURN_TIMEOUT_MS) : undefined;
  providerTimeout?.unref();
  const providerResult = stopBeforeLaunch
    ? { reply: "", exitCode: 1, command: "", rawLog: "",
      blockedReason: stopRequested ? "Stopped by operator" : "Step authorization changed before dispatch." }
    : await resolvedRunner.runTurn({
    task: runnerTask,
    prompt,
    cwd: workspace.cwd,
    ...(sessionId !== undefined ? { sessionId } : {}),
    turnNumber,
    ...(runnerMode !== "execute" ? { mode: runnerMode } : {}),
    ...(live ? { live: true } : {}),
    onOutput,
    onActivity,
    onSessionId,
    onEvent,
    harnessRoot: root,
    runId: run.id,
    runDir,
    ...(structured ? { onProcessSpawn: async (providerPid: number, providerProcessGroup: boolean) => {
      await updateRun(root, run.id, { providerPid, providerProcessGroup });
      const owner = await getTask(root, task.id);
      const active = owner?.activeSteeringAttempt;
      if (!owner?.workflowRun || owner.resolution || active?.runId !== run.id || active.pauseRequestedAt ||
          active.scopeChange || owner.workflowRun.currentStepId !== step.id ||
          currentStepNeedsApproval(workflow, owner.workflowRun) || !matchesPreparedPlan(task.workflowRun, owner.workflowRun)) {
        throw new Error("Step authorization changed before the prompt was sent.");
      }
    } } : {}),
    ...(internal.enabledExtensionIds !== undefined ? { enabledExtensionIds: internal.enabledExtensionIds } : {}),
    ...(internal.extensionEntries !== undefined ? { extensionEntries: internal.extensionEntries } : {})
  }).finally(() => clearTimeout(providerTimeout));
  const timeoutReason = timedOut ? [
    "The provider exceeded the time limit for this attempt.",
    inferAgentFailureReason(providerResult.rawLog, "", internal.agent)
  ].filter(Boolean).join(" ") : undefined;
  const result = timeoutReason ? { ...providerResult, exitCode: 1, blockedReason: timeoutReason } : providerResult;

  const current = structured ? await sealSteeringAttempt(root, task.id, run.id) : task;
  clearInflightTurn(task.id, run.id);
  clearInterval(heartbeat);
  await logWrite;

  const completedAt = now();
  if (structured && (current.resolution || current.runId !== run.id || current.workflowRun?.currentStepId !== step.id)) {
    await updateRun(root, run.id, { status: "interrupted", completedAt, blockedReason: "The workflow changed during the attempt." });
    return turnResult(run.id, current);
  }
  const attempt = current.activeSteeringAttempt;
  const isAborted = isDeletingTask(root, task.id) || Boolean(structured && attempt?.pauseRequestedAt) ||
    result.blockedReason === "Stopped by operator" ||
    result.blockedReason === "Stopped by user" ||
    Boolean(result.blockedReason?.toLowerCase().includes("stopped"));
  const turnSucceeded = result.exitCode === 0;
  const rawReply = result.reply.trim();
  const outcome: StructuredTurnOutcome = resolveSteeringOutcome({
    structured, rawReply, task: current, step, agent: internal.agent, reviewer: Boolean(internal.reviewer),
    turnSucceeded, isAborted, verifiesRevision: run.authorBaseline !== undefined
  });
  const { replyBody, receipts } = outcome;
  const scopeChange = structured && !attempt?.pauseRequestedAt && (attempt?.scopeChange ?? outcome.scopeChange);
  const approvalChanged = structured && current.workflowRun &&
    (currentStepNeedsApproval(workflow, current.workflowRun) || !matchesPreparedPlan(task.workflowRun, current.workflowRun));

  // Close out the canonical event stream so SSE clients see a terminal event.
  await eventWrite;
  await appendRunEvent(
    root,
    run.id,
    turnSucceeded && !isAborted
      ? { type: "done", exitCode: result.exitCode }
      : {
          type: "error",
          exitCode: result.exitCode,
          ...(result.blockedReason !== undefined ? { text: result.blockedReason } : {})
        }
  );

  if (!turnSucceeded && !isAborted) {
    const failureText = `${result.blockedReason ?? ""}\n${providerResult.rawLog}`;
    try {
      await recordProviderTurnCondition(root, internal, run, failureText, completedAt);
      await markPoolExhaustedFromFailure(root, internal.agent, internal.modelPoolId, failureText);
    } catch (error) {
      console.warn("provider condition recording failed", error instanceof Error ? error.message : String(error));
    }
  } else if (turnSucceeded) {
    try {
      await resolveRecoveredProviderTurnConditions(root, internal, completedAt);
      await recordSuccessfulFallback(root, internal, run, completedAt);
    } catch (error) {
      console.warn("provider condition recovery failed", error instanceof Error ? error.message : String(error));
    }
  }

  if (!scopeChange && !isAborted && !approvalChanged && !internal.reviewer && !internal.checksRemediation &&
      !internal.conversation && (!structured || (runnerMode !== "plan" && turnSucceeded))) {
    const hookBlockComplete = await runHooks(workspace.cwd, "on_turn_complete", {
      task: { id: task.id, title: task.title, description: task.description, agent: internal.agent },
      runId: run.id,
      reply: replyBody,
      exitCode: result.exitCode,
      workspace: { cwd: workspace.cwd, isRepo: workspace.isRepo }
    }, onOutput);
    if (hookBlockComplete) {
      await updateRun(root, run.id, { status: "blocked", completedAt, blockedReason: hookBlockComplete.reason });
      const blocked = await markTaskBlocked(root, task.id, hookBlockComplete.reason, {
        completedAt,
        runId: run.id
      });
      return turnResult(run.id, blocked);
    }
  }

  if (replyBody) {
    const author: HarnessMessage["author"] = internal.reviewer ? "system" : "agent";
    const prefix = internal.reviewer
      ? `### Reviewer (${internal.agent}) round ${internal.reviewer.round}\n\n`
      : internal.checksRemediation
      ? `### Checks remediation round ${internal.checksRemediation.round}\n\n`
      : internal.conversation
      ? `### Planning turn ${turnNumber}\n\n`
      : stepIsReadOnlyInvestigation(step)
      ? `### Investigation turn ${turnNumber}\n\n`
      : "";
    const messageBody = sanitizeAgentMessageBody(`${prefix}${replyBody}`).trim();
    if (messageBody) {
      await addTaskMessage(root, task.id, {
        author,
        body: messageBody,
        stepId: step.id
      });
    }
  } else if (!turnSucceeded) {
    await addTaskMessage(root, task.id, {
      author: "system",
      body: `Turn ${turnNumber} failed: ${result.blockedReason ?? `exit ${result.exitCode}`}`,
      stepId: step.id
    });
  }

  await writeFile(path.join(runDir, "summary.md"), `${replyBody || result.blockedReason || "(no reply)"}\n`, "utf8");

  const runStatus = isAborted ? "paused" : turnSucceeded ? "completed" : "blocked";
  await updateRun(root, run.id, {
    status: runStatus,
    completedAt,
    command: result.command,
    exitCode: result.exitCode,
    ...(result.blockedReason !== undefined ? { blockedReason: result.blockedReason } : {}),
    ...(effort ? { effort } : {}),
    artifacts: ["prompt.md", "summary.md", "log.txt"]
  });

  const nextSessionId =
    result.sessionId ?? (canResumeAgentSession(task, sessionContext) ? task.agentSessionId : undefined);
  const sessionUpdates = nextSessionId
    ? agentSessionFromTurn(nextSessionId, internal.agent, Boolean(internal.conversation), internal.modelPoolId, stableHash)
    : clearAgentSession();

  const baseUpdates: Partial<HarnessTask> = {
    runId: run.id,
    ...sessionUpdates,
    turnCount: turnNumber,
    updatedAt: now()
  };
  const baseClear: Array<keyof HarnessTask> = ["currentActivity"];

  // Interactive PTY turns are completed by the operator (Done/Block), not by
  // final-answer heuristics or process exit alone.
  const interactiveDone =
    result.interactive === true && result.operatorOutcome === "done" && turnSucceeded && !isAborted;

  if (structured) {
    const context = { root, task: current, run, internal, baseUpdates, completedAt };
    if (scopeChange) return finishScopeChange(context, scopeChange);
    if (isAborted) await recordStoppedAuthorEffect(context);
    if (!isAborted && approvalChanged) {
      const blocked = await markTaskBlocked(root, task.id, "Approval changed during the attempt.", { ...baseUpdates, completedAt });
      return turnResult(run.id, blocked);
    }
    if (!isAborted && !outcome.waitsForOperator) {
      const waiting = await requireSteeringReceipts(context, receipts, outcome.validForSteering);
      if (waiting) return waiting;
    }
    if (timeoutReason && !isAborted) return repairStructuredAttempt(context, timeoutReason);
  }

  if (planning) {
    return completePlanningTurn({
      root, task, workflow, run, stepId: step.id, replyBody, turnSucceeded, isAborted, interactiveDone,
      ...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
      ...(structured && outcome.validForSteering ? { steeringReceipts: receipts } : {}),
      baseUpdates, completedAt
    });
  }

  if (internal.reviewer) {
    if (structured && isAborted) {
      const paused = await markTaskPaused(root, task.id, { ...baseUpdates, blockedReason: "Stopped by operator" });
      return turnResult(run.id, paused);
    }
    const verdict = parseReviewerVerdict(replyBody);
    const revision = internal.reviewer.revision;
    if (revision) {
      try {
        const proof = current.validatedAuthorRevision;
        if (proof?.revision !== revision) throw new Error("The review revision is no longer current.");
        await assertPublishedRevision(workspace, proof);
      } catch (error) {
        const blocked = await markTaskBlocked(root, task.id, (error as Error).message, { ...baseUpdates, completedAt });
        return turnResult(run.id, blocked);
      }
    }
    if (structured && outcome.validForSteering) await saveSteeringReceipts(root, current, run, receipts);
    const requestsRework = verdict.decision === "changes_requested" && !isAborted && turnSucceeded;
    const implementationStepId = requestsRework ? findRepoRemediationStepId(workflow) : null;
    const remediationPrompt = implementationStepId ? formatReviewRemediation(verdict, structured ? "" : undefined) : undefined;
    const approvedRun = revision && turnSucceeded && verdict.decision === "approved" && current.workflowRun
      ? advanceWorkflowStep(workflow, current.workflowRun, "approved").run : undefined;
    const reachesHandoff = approvedRun && getStep(workflow, approvedRun.currentStepId).kind === "terminal";
    await updateTask(root, task.id, (current) => {
      const { currentActivity: _activity, ...cleared } = current;
      const updated: HarnessTask = {
        ...cleared,
        reviewState: verdict.decision,
        reviewRounds: (current.reviewRounds ?? 0) + 1,
        ...(revision && turnSucceeded && verdict.decision !== "none" ? {
          automatedReviewRevision: { runId: run.id, revision, decision: verdict.decision }
        } : {}),
        ...(reachesHandoff && current.mergeRequest ? {
          pendingForgeHandoffRunId: run.id
        } : {}),
        ...baseUpdates
      };
      if (structured && implementationStepId && remediationPrompt) {
        updated.reviewRemediation = { authorStepId: implementationStepId, reviewStepId: step.id, findings: remediationPrompt };
      } else if (verdict.decision === "approved" && turnSucceeded && updated.reviewRemediation?.reviewStepId === step.id) {
        delete updated.reviewRemediation;
      }
      return updated;
    });

    if (verdict.decision === "approved" && (!structured || turnSucceeded)) {
      const advanced = await advanceTaskWorkflowStep(root, task.id, "approved");
      const nextStep = getStep(workflow, advanced.workflowRun!.currentStepId);
      if (nextStep.kind === "terminal") {
        // Review accepted the work: this is the only point at which the draft
        // MR/PR becomes ready for review. No-op when there is no merge request.
        await markMergeRequestReadyAtHandoff(
          root,
          advanced,
          workspace.repoPath ?? advanced.repoPath,
          nextStep.id
        );
        const done = await markTaskCompleted(root, task.id, { ...baseUpdates, completedAt });
        void finalizeCompletedTaskMemory(root, task.id, replyBody);
        return turnResult(run.id, done);
      }
      const updated = await patchTaskExecution(
        root,
        task.id,
        { blockedReason: null },
        baseUpdates,
        { clear: baseClear }
      );
      return turnResult(run.id, updated);
    }

    if (requestsRework) {
      if (!implementationStepId || !remediationPrompt) {
        const blocked = await markTaskBlocked(
          root,
          task.id,
          "Reviewer requested changes but workflow has no implementation step.",
          { ...baseUpdates, completedAt }
        );
        return turnResult(run.id, blocked);
      }
      await addTaskMessage(root, task.id, {
        author: "system",
        body: "Reviewer asked for changes; rerunning author.",
        stepId: step.id
      });
      await routeTaskToImplementationStep(root, task.id, "changes_requested");
      await markTaskRunning(root, task.id, baseUpdates);
      return scheduleAuthorRerun(root, task.id, structured ? "" : remediationPrompt, options, implementationStepId);
    }

    const reviewRound = (task.reviewRounds ?? 0) + 1;
    const blocked = await markTaskBlocked(
      root,
      task.id,
      verdict.parseFailed
        ? `Reviewer verdict JSON could not be parsed after ${reviewRound} round(s).`
        : `Reviewer returned unclear verdict after ${reviewRound} round(s).`,
      { ...baseUpdates, completedAt }
    );
    return turnResult(run.id, blocked);
  }

  return completeAuthorTurn({
    root, internal, workflow, run, task: current, runDir, resolvedRunner, result, replyBody, isAborted,
    turnSucceeded, interactiveDone, baseUpdates, baseClear, completedAt, onOutput, onActivity, onSessionId,
    outcome

  });
}
