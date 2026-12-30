import { unverifiedCommands } from "./pressure-retry.ts";
import { runTrustedVerification, assertTrustedVerification } from "../core/review/trusted-verification.ts";
import { assertContractChecks, assertContractPaths, approvedContract } from "./execution-contract.ts";
import { contractKey } from "../core/workflows/review-policy.ts";
import { runProjectChecks } from "../core/projects/project-checks.ts";
import { describeChecksOutcome } from "../core/review/checks.ts";
import { updateRun } from "../core/tasks/runs.ts";
import { addTaskMessage, getTask, markTaskBlocked, patchTaskExecution, updateTask } from "../core/tasks/tasks.ts";
import type { HarnessRun, HarnessTask } from "../core/types.ts";
import { stepModifiesRepo, type WorkflowDefinition } from "../core/workflows/index.ts";
import { advanceWorkflowStep, currentStepNeedsApproval } from "../core/workflows/run.ts";
import { applySteeringReceipts, queuePressureRetry, queueSteeringFollowup } from "../runtime/steering.ts";
import { artifactHandoffForRun } from "../core/tasks/final-artifacts.ts";
import { submitTicketChanges, TicketChecksFailed } from "../runners/ticket-handoff.ts";
import type { AgentTurnResult } from "../runners/types.ts";
import { advanceAuthorTurnWorkflow } from "./schedule-review.ts";
import { verifiedLocalSubmission } from "./local-review.ts";
import { reviewBeforePushForWorkflow } from "../core/workflows/local-review.ts";
import { verifyAuthorAttempt, verifyNoChangeAttempt } from "./author-attempt.ts";
import { progressKey, workspaceCheckpoint } from "./retry-edits.ts";
import { canRetryPressureCheckpoint, isResourcePressure } from "../core/review/resource-pressure.ts";
import { blockCurrentAttempt, repairStructuredAttempt } from "./steering-completion.ts";
import { matchesPreparedPlan } from "./steering-result.ts";
import type { StructuredTurnOutcome } from "./structured-outcome.ts";
import type { RunTurnInternal, TurnSummary } from "./types.ts";

interface AuthorOutcomeContext {
  root: string;
  internal: RunTurnInternal;
  workflow: WorkflowDefinition;
  run: HarnessRun;
  task: HarnessTask;
  result: AgentTurnResult;
  replyBody: string;
  turnSucceeded: boolean;
  baseUpdates: Partial<HarnessTask>;
  completedAt: string;
  onOutput: (chunk: string) => void;
  outcome: StructuredTurnOutcome;
}

async function deferPressureRetry({ root, task, run, baseUpdates }: AuthorOutcomeContext, checks: string[] = []): Promise<boolean> {
  const key = await workspaceCheckpoint(root, task, "settling").catch(() => undefined);
  if (!key || !canRetryPressureCheckpoint(key, task.activeSteeringAttempt?.pressureRetryKeys ?? [])) return false;
  return queuePressureRetry(root, task.id, run.id, key, baseUpdates, checks);
}

export async function completeStructuredAuthor(context: AuthorOutcomeContext): Promise<TurnSummary> {
  const {
    root, internal, workflow, run, task, result, replyBody, turnSucceeded, baseUpdates, completedAt, onOutput, outcome
  } = context;
  const { workspace, step, options } = internal;
  const explicit = outcome.stepOutcome;
  const noChange = explicit?.kind === "no_change";
  const repoAuthor = workspace.isRepo && stepModifiesRepo(step);
  const localReview = repoAuthor && reviewBeforePushForWorkflow(workflow)?.authorStepId === step.id;
  if (explicit?.kind === "interrupted") {
    await patchTaskExecution(root, task.id, { interruptedAt: completedAt, blockedReason: explicit.text }, baseUpdates);
    return { runId: run.id, execution: "blocked" };
  }
  if (explicit?.kind === "continue") {
    if (!localReview || !turnSucceeded || result.blockedReason || !run.authorBaseline || task.pendingNativeHandoff) {
      return blockCurrentAttempt(context, result.blockedReason ?? "This attempt cannot continue automatically.");
    }
    try {
      await assertContractPaths(task, workspace.cwd, run.authorBaseline.revision);
      const key = await progressKey(root, task, "settling");
      if (key && await queueSteeringFollowup(root, task.id, run.id,
        "Continue the approved work from the verified edits.", baseUpdates, undefined, { key, report: explicit.text })) {
        return { runId: run.id, execution: "idle" };
      }
    } catch (error) {
      return blockCurrentAttempt(context, error instanceof Error ? error.message : String(error));
    }
    return blockCurrentAttempt(context, "No new implementation progress detected. Review the current edits.");
  }
  const submission = explicit?.kind === "submit" ? explicit : undefined;
  if (submission && !repoAuthor) {
    return repairStructuredAttempt(context, "This step cannot submit workspace files.");
  }
  if (explicit?.kind === "verification_deferred") {
    if (result.blockedReason) {
      await markTaskBlocked(root, task.id, result.blockedReason, { ...baseUpdates, completedAt });
      return { runId: run.id, execution: "blocked" };
    }
    if (turnSucceeded && repoAuthor && localReview && run.authorBaseline && !task.pendingNativeHandoff &&
        isResourcePressure() && !unverifiedCommands(explicit.checks, result.rawLog, "timeout").length) {
      try {
        await assertContractPaths(task, workspace.cwd, run.authorBaseline.revision);
        if (await deferPressureRetry(context, explicit.checks)) return { runId: run.id, execution: "idle" };
      } catch { /* An unverifiable checkpoint cannot be retried automatically. */ }
    }
    return repairStructuredAttempt(context, "Verification could not be deferred safely. Complete the required checks.");
  }
  if (explicit && explicit.kind !== "artifact" && explicit.kind !== "submit" && !noChange) {
    await markTaskBlocked(root, task.id, explicit.text, { ...baseUpdates, completedAt });
    return { runId: run.id, execution: "blocked" };
  }
  if (!turnSucceeded) {
    return repairStructuredAttempt(context, result.blockedReason ?? "The provider did not complete the author step.");
  }
  if (task.activeSteeringAttempt?.deferredChecks?.length &&
      (!submission || task.activeSteeringAttempt.deferredChecks.some(name => !submission.verifiedChecks?.includes(name)))) {
    return repairStructuredAttempt(context, "Rerun all deferred checks and include their passing names in verifiedChecks.");
  }
  if (noChange && (!repoAuthor || !step.branch?.["no_change"] || task.mergeRequest ||
      task.pushedAt || task.validatedAuthorRevision || task.reviewState === "changes_requested")) {
    return repairStructuredAttempt(context, "A no-change result is unavailable for this step or rework attempt.");
  }

  let authorResult: HarnessRun["authorResult"];
  if (repoAuthor) {
    if (!run.authorBaseline) return repairStructuredAttempt(context, "The author attempt did not record its starting revision.");
    try {
      if (localReview && !noChange) {
        let evidence;
        if (submission) {
          const deferred = task.activeSteeringAttempt?.deferredChecks;
          const unchanged = deferred?.length && await workspaceCheckpoint(root, task, "settling") ===
            task.activeSteeringAttempt?.pressureRetryKeys?.at(-1);
          const submitted = await submitTicketChanges({
            task: internal.task, cwd: workspace.cwd, harnessRoot: root, runId: run.id,
            turnNumber: internal.turnNumber, prompt: internal.prompt, onOutput
          }, run.authorBaseline.branch, submission.files, AbortSignal.timeout(30 * 60_000),
            unchanged ? unverifiedCommands(deferred, result.rawLog, "passed") : deferred ?? []);
          evidence = submitted.evidence;
        }
        authorResult = await verifiedLocalSubmission(workspace, await getTask(root, task.id), run.id, step.id);
        const verificationEvidence = evidence ?? await runTrustedVerification(root, task.projectId, workspace.cwd, authorResult.revision, false, task.id);
        await assertTrustedVerification(root, task.projectId, workspace.cwd, authorResult.revision, verificationEvidence);
        if (verificationEvidence) authorResult.verificationEvidence = verificationEvidence;
        await addTaskMessage(root, task.id, { author: "system", body: authorResult.checks, stepId: step.id });
      } else if (submission) {
        const { checks, evidence } = await submitTicketChanges({
          task: internal.task, cwd: workspace.cwd, harnessRoot: root, runId: run.id,
          turnNumber: internal.turnNumber, prompt: internal.prompt, onOutput
        }, run.authorBaseline.branch, submission.files, AbortSignal.timeout(30 * 60_000));
        const published = await verifyAuthorAttempt(workspace, run.authorBaseline);
        authorResult = { branch: published.branch, revision: published.revision, checks, ...(evidence ? { verificationEvidence: evidence } : {}) };
        await addTaskMessage(root, task.id, { author: "system", body: checks, stepId: step.id });
      } else {
        if (noChange) await verifyNoChangeAttempt(workspace, run.authorBaseline);
        const first = noChange ? undefined : await verifyAuthorAttempt(workspace, run.authorBaseline);
        const checks = await runProjectChecks(root, task.projectId, workspace.cwd, onOutput, task.id);
        const checksMessage = describeChecksOutcome(checks);
        await addTaskMessage(root, task.id, { author: "system", body: checksMessage, stepId: step.id });
        if (checks.pass) assertContractChecks(task, checks);
        if (noChange) {
          if (checks.outcome !== "validated" || checks.results.some(({ status }) => status !== "passed")) {
            return repairStructuredAttempt(context, "The no-change result requires all configured checks to run and pass.");
          }
          await verifyNoChangeAttempt(workspace, run.authorBaseline);
        } else {
          if (!checks.pass) return repairStructuredAttempt(context, checksMessage);
          const afterChecks = await verifyAuthorAttempt(workspace, run.authorBaseline);
          if (first?.revision !== afterChecks.revision) {
            return repairStructuredAttempt(context, "The published revision changed while the checks were running.");
          }
          const verificationEvidence = await runTrustedVerification(root, task.projectId, workspace.cwd, afterChecks.revision, false, task.id);
          await assertTrustedVerification(root, task.projectId, workspace.cwd, afterChecks.revision, verificationEvidence);
          authorResult = { branch: afterChecks.branch, revision: afterChecks.revision, checks: checksMessage,
            ...(verificationEvidence ? { verificationEvidence } : {}) };
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error instanceof TicketChecksFailed) {
        if (error.timeoutOnly && localReview && !result.blockedReason && !task.pendingNativeHandoff &&
            isResourcePressure() && await deferPressureRetry(context)) {
          return { runId: run.id, execution: "idle" };
        }
        return repairStructuredAttempt(context, reason, error.checkKey);
      }
      if (!submission) return repairStructuredAttempt(context, reason);
      await updateRun(root, run.id, { status: "blocked", blockedReason: reason });
      await markTaskBlocked(root, task.id, reason, { ...baseUpdates, completedAt });
      return { runId: run.id, execution: "blocked" };
    }
  } else if (!outcome.validForSteering) {
    return repairStructuredAttempt(context, "This step did not produce its deliverable or a blocking question.");
  }

  const current = await getTask(root, task.id);
  if (!current?.workflowRun || current.resolution || current.runId !== run.id ||
      current.workflowRun.currentStepId !== step.id || currentStepNeedsApproval(workflow, current.workflowRun) ||
      !matchesPreparedPlan(task.workflowRun, current.workflowRun)) {
    return { runId: run.id, execution: "idle" };
  }
  if (repoAuthor && run.authorBaseline) {
    try {
      await assertContractPaths(current, workspace.cwd, run.authorBaseline.revision);
      const contract = approvedContract(current);
      if (contract && authorResult) authorResult.contractProof = { key: contractKey(contract), baseRevision: current.workflowRun?.executionContractBaseRevision ?? run.authorBaseline.revision };
    } catch (error) {
      return repairStructuredAttempt(context, error instanceof Error ? error.message : String(error));
    }
  }
  const completedRun = await updateRun(root, run.id, {
    ...(authorResult ? { authorResult } : {}),
    stepArtifact: { file: "summary.md", completedAt }
  });
  let advanced = false;
  const updated = await updateTask(root, task.id, (latest) => {
    if (!latest.workflowRun || latest.resolution || latest.runId !== run.id ||
        latest.workflowRun.currentStepId !== step.id || currentStepNeedsApproval(workflow, latest.workflowRun) ||
        !matchesPreparedPlan(task.workflowRun, latest.workflowRun)) return latest;
    const accepted = applySteeringReceipts(latest, run.id, outcome.receipts);
    const artifactHandoff = explicit?.kind === "artifact" && !repoAuthor
      ? artifactHandoffForRun(latest, completedRun, step.id, completedAt)
      : undefined;
    const { currentActivity: _activity, blockedReason: _block, completedAt: _completed, ...rest } = accepted;
    if (localReview && authorResult) {
      delete rest.pendingNativeHandoff;
      delete rest.pendingLocalMerge;
      delete rest.automatedReviewRevision;
      delete rest.pushedAt;
    }
    advanced = true;
    return {
      ...rest,
      ...baseUpdates,
      workflowRun: advanceWorkflowStep(workflow, latest.workflowRun, noChange ? "no_change" : undefined, step.id).run,
      ...(artifactHandoff && latest.artifactHandoff && latest.artifactHandoff.version !== artifactHandoff.version
        ? { artifactHistory: [...(latest.artifactHistory ?? []).filter((item) => item.version !== latest.artifactHandoff!.version), latest.artifactHandoff] }
        : {}),
      ...(artifactHandoff ? { artifactHandoff } : {}),
      ...(authorResult ? {
        ...(localReview ? {} : { pushedAt: completedAt }),
        validatedAuthorRevision: { ...authorResult, runId: run.id }
      } : {})
    };
  });
  if (!advanced) return { runId: run.id, execution: "idle" };
  return advanceAuthorTurnWorkflow(root, {
    task: updated, workflow, run, replyBody, workspace,
    ...(options !== undefined ? { options } : {}),
    baseUpdates, statusClear: ["currentActivity", "blockedReason"], runId: run.id, completedAt, advancedTask: updated
  });
}
