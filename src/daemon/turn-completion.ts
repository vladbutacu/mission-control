import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";


import { settleBudgetRun } from "../core/tasks/execution-budget-store.ts";
import { freshReviewTask } from "../core/review/independence.ts";
import { listHooks, runHooks } from "../core/review/hooks.ts";
import { readIsolation } from "../core/agents/isolation/policy.ts";
import { updateRun } from "../core/tasks/runs.ts";
import { appendRunEvent, type RunEventInput } from "../core/runs/events.ts";
import { isLiveRunner } from "../runners/types.ts";
import {
  addTaskMessage,
  getTask,
  markTaskBlocked
} from "../core/tasks/tasks.ts";
import { deriveExecution } from "../core/tasks/status.ts";
import {
  agentSessionFromTurn,
  canResumeAgentSession,
  clearAgentSession,
  hashStableInstructions
} from "../core/agents/session.ts";
import { sanitizeAgentMessageBody } from "../core/agents/output.ts";
import { inferAgentFailureReason } from "../core/agents/provider-failure.ts";
import { isWorkflowPlanningStep, usesStructuredExecution } from "../core/workflows/review-policy.ts";
import {
  stepModifiesRepo,
  stepIsReadOnlyInvestigation,
  stepRunnerMode,
  type WorkflowDefinition
} from "../core/workflows/index.ts";
import type { HarnessMessage, HarnessRun, HarnessTask } from "../core/types.ts";
import type { AgentActivity, AgentRunner } from "../runners/types.ts";
import { isDeletingTask } from "../runtime/task-execution.ts";
import { mayDispatchTaskTurn } from "./dispatch-authorization.ts";
import { abortInflightTurn, canLaunchInflightTurn, clearInflightTurn } from "../runtime/sessions.ts";
import { markPoolExhaustedFromFailure } from "../core/agents/config/usage-store.ts";
import { completePlanningTurn } from "./planning-completion.ts";
import { completePlanReview, formatPlanReviewMessage } from "./plan-review.ts";
import { currentStepNeedsApproval } from "../core/workflows/run.ts";
import { sealSteeringAttempt } from "../runtime/steering.ts";
import { reportedGitWriteBlocker, resolveSteeringOutcome, type StructuredTurnOutcome } from "./structured-outcome.ts";
import {
  finishScopeChange, recordStoppedAuthorEffect, repairStructuredAttempt, requireSteeringReceipts
} from "./steering-completion.ts";
import { completeReviewTurn } from "./review-completion.ts";
import { now, type RunTurnInternal, type TurnSummary } from "./types.ts";
import {
  recordProviderTurnCondition, recordSuccessfulFallback, resolveRecoveredProviderTurnConditions
} from "./turn-provider-conditions.ts";
import { completeAuthorTurn } from "./author-completion.ts";
import { matchesPreparedPlan } from "./steering-result.ts";

const STRUCTURED_TURN_TIMEOUT_MS = 30 * 60_000;

function turnResult(runId: string, task: HarnessTask): TurnSummary {
  return { runId, execution: deriveExecution(task) };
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
  const route = JSON.stringify([internal.step.id, run.resolvedIdentity?.provider, run.resolvedIdentity?.configuredModel, run.metrics?.routeIdentity]);
  const sessionContext = { route,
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
  const beforeLaunch = await getTask(root, task.id);
  const currentAttempt = beforeLaunch?.activeSteeringAttempt;
  const stopRequested = structured && (currentAttempt?.pauseRequestedAt || currentAttempt?.scopeChange);
  const stopBeforeLaunch = isDeletingTask(root, task.id) || !canLaunchInflightTurn(task.id, run.id) ||
    !mayDispatchTaskTurn(beforeLaunch, run.id) || (structured && (!beforeLaunch || !beforeLaunch.workflowRun ||
    currentAttempt?.runId !== run.id || currentAttempt.pauseRequestedAt || currentAttempt.scopeChange ||
    beforeLaunch.workflowRun.currentStepId !== step.id || currentStepNeedsApproval(workflow, beforeLaunch.workflowRun) ||
    !matchesPreparedPlan(task.workflowRun, beforeLaunch.workflowRun)));
  let timedOut = false;
  let budgetTimedOut = internal.budgetDeadline !== undefined && Date.now() >= internal.budgetDeadline;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleBudgetDeadline = () => {
    if (internal.budgetDeadline === undefined) return;
    const remaining = internal.budgetDeadline - Date.now();
    if (remaining <= 0) {
      budgetTimedOut = true;
      abortInflightTurn(task.id, run.id, true);
    } else {
      budgetTimer = setTimeout(scheduleBudgetDeadline, Math.min(remaining, 2_147_483_647));
      budgetTimer.unref();
    }
  };
  if (!stopBeforeLaunch && !budgetTimedOut) scheduleBudgetDeadline();
  const providerTimeout = structured && !stopBeforeLaunch ? setTimeout(() => {
    timedOut = true;
    abortInflightTurn(task.id, run.id, true);
  }, options?.attemptTimeoutMs ?? STRUCTURED_TURN_TIMEOUT_MS) : undefined;
  providerTimeout?.unref();
  let reusedSession = false;
  const observeSession = (id: string) => {
    if (!internal.reviewer) onSessionId(id);
    else if (id && id === task.agentSessionId && internal.agent === task.agentSessionAgent) reusedSession = true;
  };
  const providerResult = stopBeforeLaunch || budgetTimedOut
    ? { reply: "", exitCode: 1, command: "", rawLog: "",
      blockedReason: budgetTimedOut ? "Execution time budget exhausted." : stopRequested ? "Stopped by operator" : "Step authorization changed before dispatch." }
    : await resolvedRunner.runTurn({
    task: internal.reviewer ? freshReviewTask(runnerTask) : runnerTask,
    prompt,
    cwd: workspace.cwd,
    ...(sessionId !== undefined ? { sessionId } : {}),
    turnNumber,
    ...(runnerMode !== "execute" ? { mode: runnerMode } : {}),
    ...(live ? { live: true } : {}),
    onOutput,
    onActivity,
    onSessionId: observeSession,
    onEvent,
    harnessRoot: root,
    runId: run.id,
    runDir,
    ...((structured || internal.budgetEnabled) ? { onProcessSpawn: async (providerPid: number, providerProcessGroup: boolean) => {
      await updateRun(root, run.id, { providerPid, providerProcessGroup });
      if (!structured) return;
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
  }).finally(() => { clearTimeout(providerTimeout); clearTimeout(budgetTimer); });
  const timeoutReason = budgetTimedOut ? "Execution time budget exhausted." : timedOut ? [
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
  const authorBlocker = !isAborted && run.authorBaseline
    ? outcome.stepOutcome?.kind === "failure" ? outcome.stepOutcome.text
      : reportedGitWriteBlocker(rawReply) ?? reportedGitWriteBlocker(result.blockedReason ?? "")
    : undefined;
  if (internal.reviewer && result.sessionId) observeSession(result.sessionId);
  const sessionBlocker = reusedSession && !isAborted
    ? "The reviewer reused the author’s session. Retry review in a fresh session." : undefined;
  const runBlockedReason = sessionBlocker ?? authorBlocker ?? result.blockedReason;
  const planVersion = internal.reviewer?.planVersion;
  const scopeChange = structured && !attempt?.pauseRequestedAt &&
    (attempt?.scopeChange ?? (planVersion === undefined ? outcome.scopeChange : undefined));
  const approvalChanged = structured && current.workflowRun &&
    (currentStepNeedsApproval(workflow, current.workflowRun) || !matchesPreparedPlan(task.workflowRun, current.workflowRun));

  // Close out the canonical event stream so SSE clients see a terminal event.
  await eventWrite;
  if (internal.budgetEnabled) await settleBudgetRun(root, task.id, run);
  await appendRunEvent(
    root,
    run.id,
    turnSucceeded && !isAborted && !authorBlocker && !sessionBlocker
      ? { type: "done", exitCode: result.exitCode }
      : {
          type: "error",
          exitCode: result.exitCode,
          ...(runBlockedReason !== undefined ? { text: runBlockedReason } : {})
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
    const isolation = await readIsolation(root, task.projectId);
    const hookBlockComplete = isolation
      ? (await listHooks(workspace.cwd)).length
        ? { reason: "Project hooks require host execution and are unavailable in isolated projects." } : undefined
      : await runHooks(workspace.cwd, "on_turn_complete", {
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
    const displayBody = planVersion !== undefined ? formatPlanReviewMessage(replyBody) : replyBody;
    const messageBody = sanitizeAgentMessageBody(`${prefix}${displayBody}`).trim();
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

  const runStatus = isAborted ? "paused" : turnSucceeded && !authorBlocker && !sessionBlocker ? "completed" : "blocked";
  await updateRun(root, run.id, {
    status: runStatus,
    completedAt,
    command: result.command,
    exitCode: result.exitCode,
    ...(runBlockedReason !== undefined ? { blockedReason: runBlockedReason } : {}),
    ...(effort ? { effort } : {}),
    artifacts: ["prompt.md", "summary.md", "log.txt"]
  });

  const nextSessionId =
    internal.reviewer ? undefined : result.sessionId ?? sessionId;
  const sessionUpdates = nextSessionId
    ? agentSessionFromTurn(nextSessionId, internal.agent, Boolean(internal.conversation), internal.modelPoolId, stableHash, route)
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

  if (sessionBlocker) {
    const blocked = await markTaskBlocked(root, task.id, sessionBlocker, { ...baseUpdates, completedAt });
    return turnResult(run.id, blocked);
  }
  if (structured) {
    const context = { root, task: current, run, internal, baseUpdates, completedAt };
    if (scopeChange) return finishScopeChange(context, scopeChange);
    if (isAborted) await recordStoppedAuthorEffect(context);
    if (!isAborted && approvalChanged) {
      const blocked = await markTaskBlocked(root, task.id, "Approval changed during the attempt.", { ...baseUpdates, completedAt });
      return turnResult(run.id, blocked);
    }
    if (authorBlocker) {
      const blocked = await markTaskBlocked(root, task.id, authorBlocker, { ...baseUpdates, completedAt });
      return turnResult(run.id, blocked);
    }
    if (!isAborted && !outcome.waitsForOperator && (turnSucceeded || planVersion === undefined)) {
      const waiting = await requireSteeringReceipts(context, receipts, outcome.validForSteering);
      if (waiting) return waiting;
    }
    if (timeoutReason && !isAborted && planVersion === undefined) return repairStructuredAttempt(context, timeoutReason);
  }

  if (planning) {
    return completePlanningTurn({
      root, task, workflow, run, stepId: step.id, replyBody, turnSucceeded, isAborted, interactiveDone,
      ...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
      ...(structured && outcome.validForSteering ? { steeringReceipts: receipts } : {}),
      baseUpdates, completedAt
    });
  }

  if (planVersion !== undefined) {
    return completePlanReview({
      root, task, workflow, stepId: step.id, runId: run.id, version: planVersion,
      replyBody, turnSucceeded, isAborted, baseUpdates, completedAt, receipts,
      ...(result.blockedReason ? { blockedReason: result.blockedReason } : {})
    });
  }

  if (internal.reviewer) {
    return completeReviewTurn({
      root, task: current, internal, workflow, run, replyBody, structured,
      isAborted, turnSucceeded, outcome, receipts, baseUpdates, baseClear, completedAt
    });
  }

  return completeAuthorTurn({
    root, internal, workflow, run, task: current, runDir, resolvedRunner, result, replyBody, isAborted,
    turnSucceeded, interactiveDone, baseUpdates, baseClear, completedAt, onOutput, onActivity, onSessionId,
    outcome

  });
}
