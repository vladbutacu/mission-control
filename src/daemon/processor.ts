import { pressureRetryIsWaiting } from "./pressure-retry.ts";
import { scheduleReviewerTurn } from "./schedule-review.ts";
import { assessmentSchema } from "../core/agents/assessment.ts";
import { buildFollowupCapturePrompt } from "../core/review/followup-capture.ts";
import { describeCheckPlan } from "../core/review/checks.ts";
import { planProjectChecks } from "../core/projects/project-checks.ts";
import {
  formatWorkspaceArtifactsSection,
  gatherWorkspaceArtifacts
} from "../core/worktrees/workspace-artifacts.ts";
import { shouldAttachWorkspaceArtifacts } from "../core/workflows/mechanics.ts";
import { loadSkillsIndex } from "../core/catalog/kernel.ts";
import {
  inspectPostTurnGit,
  prepareStepWorkspace
} from "../core/worktrees/worktrees.ts";
import {
  advanceTaskWorkflowStep,
  getTask,
  markTaskBlocked,
  markTaskRunning,
  patchTaskExecution,
  rehydrateTaskTargets,
  routeTaskToMergeRequestStep,
  updateTask
} from "../core/tasks/tasks.ts";
import { listAllRuns } from "../core/tasks/runs.ts";
import {
  isTaskRunnable,
  isTaskRunning
} from "../core/tasks/status.ts";
import {
  currentStepNeedsApproval,
  getCurrentStep
} from "../core/workflows/run.ts";
import {
  buildConversationFollowupPrompt,
  buildConversationPrompt,
  buildFollowupPrompt,
  hasOperatorReplySinceLastAgentTurn,
  REPOSITORY_PLANNING_INSTRUCTIONS
} from "../core/workflows/prompts.ts";
import { stepSkillReferenceError } from "../core/workflows/skill-validation.ts";
import {
  findImplementationStepId,
  loadWorkflow,
  stepRunnerMode
} from "../core/workflows/index.ts";
import type { HarnessTask } from "../core/types.ts";
import { isWorkflowPlanningStep, reviewPlanArtifact, usesStructuredExecution } from "../core/workflows/review-policy.ts";
import { reviewBeforePushForWorkflow } from "../core/workflows/local-review.ts";
import { withTaskExecution } from "../runtime/task-execution.ts";
import { listInflightTaskIds } from "../runtime/sessions.ts";
import { createRunnerForRouting } from "../runners/index.ts";
import { createReviewTeamRunner } from "./review-team-runner.ts";
import type { ResolvedRouting } from "../core/agents/stage-agents.ts";
import { buildMemoryRecallSection } from "../memory/recall.ts";
import { executeAgentTurn, resolveTurnAgent } from "./agent-turn.ts";
import { loadRequiredSkillSection } from "../core/workflows/required-skill.ts";
import { buildInitialPrompt, buildStableAgentPrefix } from "./prompts.ts";
import { executeCreateMergeRequestStep } from "./step-handlers/merge-request.ts";
import { executeResolveConflictsStep } from "./step-handlers/resolve-conflicts.ts";
import { now, type ProcessOptions, type RunTurnInternal, type TurnSummary } from "./types.ts";
import { retryTask } from "./retry-edits.ts";
import { prepareTurnWorkspace } from "./workspace-preparation.ts";
import { buildPlanReviewerPrompt } from "./plan-review.ts";
import { prepareArtifactReview } from "./prepare-artifact-review.ts";

export type { ProcessOptions, TurnSummary } from "./types.ts";
export {
  processAllApprovedTasks,
  processNextApprovedTask,
  resumeTask,
  runOperatorFollowupTurn,
  shouldAutoRunAuthorForOperatorFollowup
} from "./processor-queue.ts";

const gitWorkflowSteps = new Set<string>();

function executionRoutingContext(routing: ResolvedRouting) {
  return routing.request ? { routing, routeRequest: routing.request, explanation: routing.explanation ?? null } : undefined;
}
export { looksLikeFinalAnswer } from "./final-answer.ts";

function reviewRequiresMergeRequest(task: HarnessTask): boolean {
  return Boolean(
    task.repoPath &&
      task.branch &&
      task.pushedAt &&
      task.workflowRun?.completedSteps.includes("create_merge_request") &&
      !task.mergeRequest
  );
}

async function hasPersistedRunningRun(root: string, taskId: string): Promise<boolean> {
  const runs = await listAllRuns(root);
  return runs.some((run) => run.taskId === taskId && run.status === "running");
}

export async function runTaskTurn(
  root: string,
  taskId: string,
  options?: ProcessOptions
): Promise<TurnSummary | null> {
  return withTaskExecution(root, taskId, () => dispatchTaskTurn(root, taskId, options));
}

async function dispatchTaskTurn(root: string, taskId: string, options?: ProcessOptions): Promise<TurnSummary | null> {
  const stored = await getTask(root, taskId);
  const task = stored && options?.retryFrom ? retryTask(stored, options.retryFrom) : stored;
  if (!task || !task.workflowRun || pressureRetryIsWaiting(task)) return null;
  if (isTaskRunning(task, listInflightTaskIds())) return null;
  if (task.activeSteeringAttempt?.phase === "settling" &&
      task.activeSteeringAttempt.stepId === task.workflowRun.currentStepId) return null;
  if (await hasPersistedRunningRun(root, task.id)) return null;

  const workflow = await loadWorkflow(root, task.workflowRun.workflowId);
  const localReview = reviewBeforePushForWorkflow(workflow);
  const step = getCurrentStep(workflow, task.workflowRun);
  const structured = usesStructuredExecution(task.workflowRun);
  const planReview = workflow.planReview?.reviewStepId === step.id ? workflow.planReview : undefined;
  if (structured && task.workflowRun.planQuestion && !hasOperatorReplySinceLastAgentTurn(task)) return null;
  if (step.kind === "terminal") return null;
  if (currentStepNeedsApproval(workflow, task.workflowRun)) return null;
  if (!isTaskRunnable(task, workflow)) return null;

  if (step.kind === "agent_turn" && step.agent === "none") {
    const advanced = await advanceTaskWorkflowStep(root, task.id);
    const nextStep = getCurrentStep(workflow, advanced.workflowRun!);
    if (nextStep.kind === "terminal" || advanced.resolution === "completed") {
      return { runId: task.runId ?? task.id, execution: "idle" };
    }
    return runTaskTurn(root, task.id, options);
  }

  const implementationStepId = findImplementationStepId(workflow);
  if (
    !usesStructuredExecution(task.workflowRun) &&
    implementationStepId &&
    task.workflowRun.currentStepId === implementationStepId &&
    task.pushedAt &&
    step.kind === "agent_turn" &&
    step.skill === "pr-driven-execution"
  ) {
    const recoveryWorkspace = await prepareStepWorkspace(task, step, { harnessRoot: root });
    const gitState = await inspectPostTurnGit(recoveryWorkspace);
    if (gitState?.pushed) {
      await advanceTaskWorkflowStep(root, task.id);
      return runTaskTurn(root, task.id, options);
    }
  }

  const isFirstTurn = (task.turnCount ?? 0) === 0;
  const turnNumber = (task.turnCount ?? 0) + 1;
  const taskWithTargets = await rehydrateTaskTargets(root, task);
  const workspace = await prepareTurnWorkspace(root, taskWithTargets,
    planReview ? workflow.steps[planReview.planningStepId]! : step);
  if ("execution" in workspace) return workspace;
  await updateTask(root, taskWithTargets.id, (current) => {
    const nextRepoPath = workspace.repoPath ?? current.repoPath;
    const nextBranch = workspace.branch ?? current.branch;
    return {
      ...current,
      workspacePath: workspace.cwd,
      ...(nextRepoPath !== undefined ? { repoPath: nextRepoPath } : {}),
      ...(nextBranch !== undefined ? { branch: nextBranch } : {}),
      updatedAt: now()
    };
  });

  const refreshed = (await getTask(root, taskWithTargets.id))!;
  const skills = await loadSkillsIndex(root);
  const workflowId = task.workflowRun.workflowId;
  const operatorFollowup = hasOperatorReplySinceLastAgentTurn(refreshed)
    ? (refreshed.messages ?? []).filter((m) => m.author === "operator").at(-1)?.body
    : undefined;
  const memorySection = await buildMemoryRecallSection(root, refreshed, {
    ...(operatorFollowup !== undefined ? { extraQuery: operatorFollowup } : {})
  });

  const skillReferenceError = await stepSkillReferenceError(root, step);
  if (skillReferenceError) {
    await markTaskBlocked(root, refreshed.id, skillReferenceError);
    return { runId: refreshed.runId ?? refreshed.id, execution: "blocked" };
  }

  let requiredSkill;
  if (step.skill) {
    try {
      requiredSkill = await loadRequiredSkillSection(root, step);
    } catch {
      await markTaskBlocked(
        root,
        refreshed.id,
        `Workflow step "${step.id}" requires skill "${step.skill}" but it could not be loaded.`
      );
      return { runId: refreshed.runId ?? refreshed.id, execution: "blocked" };
    }
  }

  const requiredSkillSection = requiredSkill?.section ?? "";
  const stablePrefix = buildStableAgentPrefix(
    root,
    refreshed,
    skills,
    workflowId,
    step,
    requiredSkillSection
  );

  let prompt: string;
  let routing: ResolvedRouting | undefined;
  let conversation = false;
  const repositoryPlanning = Boolean(workspace.repoPath || refreshed.repoPath);

  if (step.kind === "conversation") {
    conversation = true;
    const agentResult = await resolveTurnAgent(root, refreshed, step.id, options?.runner, options?.installedToolIds);
    if ("execution" in agentResult) return agentResult;
    routing = agentResult;
    const conversationTask = structured && isWorkflowPlanningStep(step, refreshed.workflowRun) &&
      refreshed.workflowRun?.planReviews?.at(-1)?.verdict === "changes_requested"
      ? { ...refreshed, messages: refreshed.messages.filter(message => message.author === "operator" ||
          (message.stepId !== step.id && message.stepId !== refreshed.workflowRun?.reviewPolicy?.reviewStepId)) }
      : refreshed;
    prompt = operatorFollowup
      ? buildConversationFollowupPrompt(conversationTask, step, workspace.cwd, root, stablePrefix, memorySection, repositoryPlanning)
      : buildConversationPrompt(conversationTask, step, workspace.cwd, root, stablePrefix, memorySection, repositoryPlanning);
  } else if (step.kind === "review") {
    if (!planReview && !localReview && reviewRequiresMergeRequest(refreshed)) {
      // The create_merge_request step is marked complete but no merge request was
      // ever persisted (e.g. it was advanced via an operator rollback/skip rather
      // than executed). Resuming review can never satisfy this precondition, so
      // reopen create_merge_request and re-run it. Its handler reuses an existing
      // open PR/MR or creates one, persists the metadata, and advances to review.
      await routeTaskToMergeRequestStep(root, refreshed.id);
      return runTaskTurn(root, taskId, options);
    }

    const plan = planReview ? reviewPlanArtifact(refreshed.workflowRun) : undefined;
    if (planReview && (!structured || !plan || refreshed.workflowRun?.reviewPolicy?.reviewStepId !== step.id)) {
      const blocked = await markTaskBlocked(root, refreshed.id, "Plan review requires a saved plan for this workflow step.");
      return { runId: blocked.runId ?? blocked.id, execution: "blocked" };
    }
    const reviewerRouting = await resolveTurnAgent(root, refreshed, step.id,
      options?.reviewerRunner ?? options?.runner, options?.installedToolIds);
    if ("execution" in reviewerRouting) return reviewerRouting;

    let reviewer: NonNullable<RunTurnInternal["reviewer"]>;
    let reviewSnapshot: { baseRevision: string; candidateRevision: string; diff: string; diffTruncated: boolean } | undefined;
    const reviewTeamConfig = !planReview && step.id === "review" ? refreshed.reviewTeamConfig : undefined;
    if (plan) {
      prompt = buildPlanReviewerPrompt(root, refreshed, plan);
      reviewer = { round: (refreshed.workflowRun?.planReviews?.length ?? 0) + 1, planVersion: plan.version };
    } else {
      const prepared = await prepareArtifactReview(root, refreshed, workflow, step, workspace, memorySection);
      if ("execution" in prepared) return prepared;
      ({ prompt, reviewer, snapshot: reviewSnapshot } = prepared);
    }
    await markTaskRunning(root, refreshed.id, { startedAt: refreshed.startedAt ?? now() });
    const suppliedReviewerRunner = options?.reviewerRunner ?? options?.runner;
    const defaultReviewerRunner = reviewTeamConfig
      ? undefined
      : suppliedReviewerRunner ??
        (await createRunnerForRouting(root, reviewerRouting, { stepContext: { stepKind: step.kind, reviewer: true } }));
    const reviewerRunner = reviewTeamConfig
      ? await createReviewTeamRunner({
          root,
          config: reviewTeamConfig,
          task: refreshed,
          fallbackRunner: suppliedReviewerRunner ?? await createRunnerForRouting(root, reviewerRouting, {
            stepContext: { stepKind: step.kind, reviewer: true }
          }),
          ...(reviewSnapshot ? { snapshot: reviewSnapshot } : {}),
          fallbackRoute: { toolId: reviewerRouting.toolId, modelPoolId: reviewerRouting.modelPoolId },
          ...(suppliedReviewerRunner ? { injectedRunner: suppliedReviewerRunner } : {})
        })
      : defaultReviewerRunner!;
    if (reviewTeamConfig && reviewerRunner.reviewerAttempts === 0) {
      const blocked = await markTaskBlocked(root, refreshed.id, "No remaining task budget permits retrying the incomplete specialist review.");
      return { runId: blocked.runId ?? blocked.id, execution: "blocked" };
    }
    const reviewerTask = (await getTask(root, refreshed.id))!;
    const reviewerRoutingContext = executionRoutingContext(reviewerRouting);
    return executeAgentTurn(root, {
      task: reviewerTask,
      ...(requiredSkill ? { requiredSkill } : {}),
      prompt,
      agent: reviewerRouting.toolId,
      modelPoolId: reviewerRouting.modelPoolId,
      supportsEffort: reviewerRouting.supportsEffort,
      ...(reviewerRouting.effectiveEffort ? { effectiveEffort: reviewerRouting.effectiveEffort } : {}),
      workspace,
      resolvedRunner: reviewerRunner,
      ...(options !== undefined ? { options } : {}),
      turnNumber: refreshed.turnCount ?? 0,
      isFirstTurn: false,
      step,
      reviewer,
      enabledExtensionIds: reviewerRouting.extensions,
      extensionEntries: reviewerRouting.extensionEntries,
      ...(reviewerRoutingContext ? { routingContext: reviewerRoutingContext } : {})
    });
  } else if (step.kind === "create_merge_request") {
    const key = root + "\0" + taskId;
    if (gitWorkflowSteps.has(key)) return null;
    gitWorkflowSteps.add(key);
    let mrSummary: TurnSummary;
    try {
      const current = await getTask(root, taskId);
      if (!current || current.workflowRun?.currentStepId !== step.id || !isTaskRunnable(current, workflow)) return null;
      mrSummary = await executeCreateMergeRequestStep(root, current, workspace, workflow, step, options);
    } finally {
      gitWorkflowSteps.delete(key);
    }
    const afterMr = (await getTask(root, taskId))!;
    if (afterMr.workflowRun) {
      const afterStep = getCurrentStep(workflow, afterMr.workflowRun);
      const hasMergeRequestForReview = Boolean(afterMr.mergeRequest);
      if (afterStep.kind === "resolve_conflicts") {
        return runTaskTurn(root, taskId, options);
      }
      if (
        afterStep.kind === "review" &&
        hasMergeRequestForReview
      ) {
        await patchTaskExecution(root, taskId, { blockedReason: null });
        return scheduleReviewerTurn(root, taskId, options);
      }
    }
    return mrSummary;
  } else if (step.kind === "resolve_conflicts") {
    const key = root + "\0" + taskId;
    if (gitWorkflowSteps.has(key)) return null;
    gitWorkflowSteps.add(key);
    let resolveSummary: TurnSummary;
    try {
      const current = await getTask(root, taskId);
      if (!current || current.workflowRun?.currentStepId !== step.id || !isTaskRunnable(current, workflow)) return null;
      resolveSummary = await executeResolveConflictsStep(root, current, workspace, workflow, step, options);
    } finally {
      gitWorkflowSteps.delete(key);
    }
    const afterResolve = (await getTask(root, taskId))!;
    if (afterResolve.workflowRun) {
      const afterStep = getCurrentStep(workflow, afterResolve.workflowRun);
      if (afterStep.kind === "review" && (afterResolve.mergeRequest || localReview)) {
        return scheduleReviewerTurn(root, taskId, options);
      }
    }
    return resolveSummary;
  } else {
      const agentResult = await resolveTurnAgent(root, refreshed, step.id, options?.runner, options?.installedToolIds);
    if ("execution" in agentResult) return agentResult;
    routing = agentResult;
    if (step.skill === "tech-debt-capture") {
      prompt = buildFollowupCapturePrompt(refreshed, memorySection);
    } else {
      const useInitialPrompt =
        isFirstTurn || (step.kind === "agent_turn" && !hasOperatorReplySinceLastAgentTurn(refreshed));
      prompt = useInitialPrompt
        ? buildInitialPrompt(
            root,
            refreshed,
            skills,
            workspace,
            workflowId,
            step,
            memorySection,
            describeCheckPlan(await planProjectChecks(root, refreshed.projectId, workspace.cwd)),
            requiredSkillSection
          )
        : buildFollowupPrompt(refreshed, root, stablePrefix, memorySection);
    }
    if (shouldAttachWorkspaceArtifacts(step.skill)) {
      const artifacts = await gatherWorkspaceArtifacts(workspace);
      prompt += `\n\n${formatWorkspaceArtifactsSection(artifacts)}`;
    }
  }

  if (!options?.retryFrom) await markTaskRunning(root, refreshed.id, { startedAt: refreshed.startedAt ?? now() });
  const resolvedRunner =
    options?.runner ??
    (await createRunnerForRouting(root, routing!, {
      ...(structured ? { interactive: false } : {}),
      stepContext: {
        stepKind: step.kind,
        mode: stepRunnerMode(step),
        reviewer: false,
        checksRemediation: false
      }
    }));
  if (structured) {
    const planning = isWorkflowPlanningStep(step, refreshed.workflowRun);
    const artifacts = refreshed.workflowRun?.planArtifacts ?? [];
    if (artifacts.length) {
      const recentByStep = new Map(artifacts.map((artifact) => [artifact.stepId, artifact]));
      prompt += [...recentByStep.values()].map((artifact) =>
        `\n\n## Saved plan from ${artifact.stepId}, version ${artifact.version}\n\n${artifact.content}`
      ).join("");
    }
    if (planning) {
      prompt += "\n\nAssess the remaining implementation after this plan. Include assessment using this schema. Use light/high for a bounded verified change, standard/medium for routine implementation, advanced/high for complex work, and frontier only for exceptional unresolved reasoning. Default maximum is advanced. " + JSON.stringify(assessmentSchema);
      if (repositoryPlanning) prompt += "\n\nTrace each acceptance criterion through its real callers and failure paths. Match each gap to a test that would fail today. Check lifecycle transitions, incomplete data and verification prerequisites where relevant. On revision, resolve every finding in the saved plan, retain verified decisions and check adjacent risks before resubmitting.";
      const review = refreshed.workflowRun?.planReviews?.at(-1);
      if (review?.verdict === "changes_requested" && review.version === reviewPlanArtifact(refreshed.workflowRun)?.version) {
        prompt += `\n\n## Plan review findings\n\n${review.findings}`;
      }
      if (refreshed.workflowRun?.planQuestion) prompt += "\n\n## Question for the operator\n\n" + refreshed.workflowRun.planQuestion;
      const decision = refreshed.workflowRun?.reviewPolicy?.openDecision;
      if (decision) prompt += `\n\n## Decision to address\n\n${decision}`;
      if (refreshed.workflowRun?.planRepairAttempts) {
        prompt += "\n\nYour previous result lacked a usable plan or blocking question. Return one now.";
      }
      prompt += '\n\nReturn a JSON object with outcome "plan", Markdown content, non-empty references identifying supporting evidence, scope "unchanged" or "changed", and openDecision (a string or null). If you need a decision before preparing that plan, return {"outcome":"question","text":"Your question"}. If you cannot complete the step, return {"outcome":"failure","text":"Specific reason"}.';
      prompt += '\n\nWhen the investigation establishes whether unattended work is appropriate, include reviewRecommendation with mode "final_only", "plan_and_final", or "investigate", a reason, openDecision, and uncertainty. For "final_only", both openDecision and uncertainty must be null. Any unresolved decision or material uncertainty requires review.';
    }
  }
  if (repositoryPlanning && isWorkflowPlanningStep(step, refreshed.workflowRun)) {
    if (step.kind !== "conversation") prompt += `\n\n${REPOSITORY_PLANNING_INSTRUCTIONS}`;
    if (!workspace.repoPath) {
      prompt += "\n\nNo repository workspace was prepared. Report the missing access before making claims about existing code.";
    }
  }
  const executionTask = (await getTask(root, refreshed.id))!;
  const routingContext = executionRoutingContext(routing!);
  return executeAgentTurn(root, {
    task: executionTask,
    ...(requiredSkill ? { requiredSkill } : {}),
    prompt,
    agent: routing!.toolId,
    modelPoolId: routing!.modelPoolId,
    supportsEffort: routing!.supportsEffort,
    ...(routing!.effectiveEffort ? { effectiveEffort: routing!.effectiveEffort } : {}),
    workspace,
    resolvedRunner,
    ...(options !== undefined ? { options } : {}),
    turnNumber,
    isFirstTurn,
    step,
    ...(conversation ? { conversation } : {}),
    enabledExtensionIds: routing!.extensions,
    extensionEntries: routing!.extensionEntries,
    ...(routingContext ? { routingContext } : {})
  });
}
