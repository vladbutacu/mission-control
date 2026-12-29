import { assertSafeGit, taskIsolation } from "../../core/agents/isolation/boundary.ts";
import {
  abortMerge,
  attemptBaseMerge,
  buildConflictRemediationPrompt,
  describeBaseMergeOutcome,
  pushCurrentBranch
} from "../../core/review/merge-conflicts.ts";
import {
  addTaskMessage,
  advanceTaskWorkflowStep,
  markTaskBlocked,
  markTaskRunning,
  updateTask
} from "../../core/tasks/tasks.ts";
import { deriveExecution } from "../../core/tasks/status.ts";
import { runTrustedVerification, assertTrustedVerification } from "../../core/review/trusted-verification.ts";
import { runProjectChecks } from "../../core/projects/project-checks.ts";
import { describeChecksOutcome } from "../../core/review/checks.ts";
import { REPO_BINDING_BLOCKED_REASON } from "../../core/tasks/repo-binding.ts";
import { usesStructuredExecution } from "../../core/workflows/review-policy.ts";
import {
  findImplementationStepId,
  findRepoRemediationStepId,
  type WorkflowDefinition,
  type WorkflowStep
} from "../../core/workflows/index.ts";
import type { HarnessTask } from "../../core/types.ts";
import type { PreparedWorkspace } from "../../core/worktrees/worktrees.ts";
import { scheduleAuthorRerun } from "../agent-turn.ts";
import {
  fingerprintRemediationError,
  REMEDIATION_STAGNATION_LIMIT,
  shouldStopRemediation
} from "../remediation.ts";
import { now, type ProcessOptions, type TurnSummary } from "../types.ts";
import { assertContractChecks, assertContractPaths } from "../execution-contract.ts";
import { assertPublishedRevision, inspectGit, remoteRevision, verifyAuthorAttempt } from "../author-attempt.ts";
import { assertLocalCandidate, mergeIndexHash, recordLocalReviewBase } from "../local-review.ts";
import { reviewBeforePushForWorkflow } from "../../core/workflows/local-review.ts";

const PUSH_ERROR_MAX = 500;

/**
 * Merge the latest base branch into the task branch so the PR/MR stays mergeable.
 * Clean merges are pushed and the workflow advances; true conflicts route back to
 * the author step with a resolution prompt (capped like mechanical-check remediation).
 */
export async function executeResolveConflictsStep(
  root: string,
  task: HarnessTask,
  workspace: PreparedWorkspace,
  workflow: WorkflowDefinition,
  step: WorkflowStep,
  options?: ProcessOptions
): Promise<TurnSummary> {
  const runId = task.runId ?? task.id;
  if (await taskIsolation(root, task.projectId, task.id)) await assertSafeGit(workspace.cwd);
  const local = reviewBeforePushForWorkflow(workflow)?.resolveStepId === step.id;

  if (!workspace.isRepo || !workspace.repoPath) {
    if (local) {
      await markTaskBlocked(root, task.id, REPO_BINDING_BLOCKED_REASON);
      return { runId, execution: "blocked" };
    }
    const advanced = await advanceTaskWorkflowStep(root, task.id);
    return { runId, execution: deriveExecution(advanced) };
  }

  const expected = task.validatedAuthorRevision;
  if (usesStructuredExecution(task.workflowRun)) {
    try {
      if (!expected) throw new Error("Conflict resolution requires a validated author revision.");
      if (local) {
        const actual = await assertLocalCandidate(workspace, expected);
        if (actual.remoteRevision !== expected.localReview?.remoteRevision) {
          throw new Error("The remote branch changed before local review.");
        }
      } else {
        await assertPublishedRevision(workspace, expected);
      }
    } catch (error) {
      await markTaskBlocked(root, task.id, (error as Error).message, { completedAt: now() });
      return { runId, execution: "blocked" };
    }
  }
  const result = await attemptBaseMerge(workspace.cwd, workspace.repoPath);

  await addTaskMessage(root, task.id, {
    author: "system",
    body: describeBaseMergeOutcome(result),
    stepId: step.id
  });

  if (local && result.status !== "conflicted") {
    try {
      await recordLocalReviewBase(root, task, workspace, result);
    } catch (error) {
      await markTaskBlocked(root, task.id, (error as Error).message, { completedAt: now() });
      return { runId, execution: "blocked" };
    }
  }

  if (!local && result.status === "merged_clean" && workspace.branch) {
    const checks = expected && await runProjectChecks(root, task.projectId, workspace.cwd, undefined, task.id);
    let verificationEvidence;
    try {
      const revision = await inspectGit(workspace.cwd, ["rev-parse", "HEAD"]);
      verificationEvidence = await runTrustedVerification(root, task.projectId, workspace.cwd, revision, false, task.id);
      await assertTrustedVerification(root, task.projectId, workspace.cwd, revision, verificationEvidence);
    } catch (error) {
      await markTaskBlocked(root, task.id, (error as Error).message, { completedAt: now() });
      return { runId, execution: "blocked" };
    }
    try {
      if (expected?.contractProof) await assertContractPaths(task, workspace.cwd, expected.contractProof.baseRevision);
      if (checks) assertContractChecks(task, checks);
    } catch (error) {
      await markTaskBlocked(root, task.id, (error as Error).message, { completedAt: now() });
      return { runId, execution: "blocked" };
    }
    if (checks && !checks.pass) {
      await markTaskBlocked(root, task.id, describeChecksOutcome(checks), { completedAt: now() });
      return { runId, execution: "blocked" };
    }
    const push = await pushCurrentBranch(workspace.cwd, workspace.branch);
    if (push.exitCode !== 0) {
      await markTaskBlocked(
        root,
        task.id,
        `Merged \`${result.baseBranch}\` into the branch but pushing the merge failed: ${push.output
          .trim()
          .slice(0, PUSH_ERROR_MAX)}`,
        { completedAt: now() }
      );
      return { runId, execution: "blocked" };
    }
    try {
      const merged = expected && await verifyAuthorAttempt(workspace, { ...expected, remoteRevision: expected.revision });
      await updateTask(root, task.id, (current) => ({
        ...current,
        pushedAt: now(),
        updatedAt: now(),
        ...(expected && merged && checks ? {
          validatedAuthorRevision: { ...expected, revision: merged.revision, checks: describeChecksOutcome(checks),
            ...(verificationEvidence ? { verificationEvidence } : {}) }
        } : {})
      }));
    } catch (error) {
      await markTaskBlocked(root, task.id, (error as Error).message, { completedAt: now() });
      return { runId, execution: "blocked" };
    }
  }

  if (result.status !== "conflicted") {
    const advanced = await advanceTaskWorkflowStep(root, task.id);
    return { runId, execution: deriveExecution(advanced) };
  }

  const round = (task.conflictRound ?? 0) + 1;
  const remediationStepId = findImplementationStepId(workflow) ?? findRepoRemediationStepId(workflow);
  const fingerprint = fingerprintRemediationError(result.conflictedFiles.join("\n"));
  const streak =
    task.lastRemediationFingerprint === fingerprint ? (task.remediationStreak ?? 0) + 1 : 1;

  if (!remediationStepId || shouldStopRemediation(round, streak)) {
    await abortMerge(workspace.cwd);
    await markTaskBlocked(
      root,
      task.id,
      streak >= REMEDIATION_STAGNATION_LIMIT
        ? `Merge conflict resolution blocked: same conflict repeated ${streak} times`
        : `Merge conflict resolution blocked after ${round} attempts`,
      { completedAt: now() }
    );
    return { runId, execution: "blocked" };
  }

  let pendingLocalMerge: HarnessTask["pendingLocalMerge"];
  if (local) {
    try {
      const cwd = workspace.cwd;
      const revision = await inspectGit(cwd, ["rev-parse", "--verify", "MERGE_HEAD"]);
      if (revision !== await remoteRevision(cwd, result.baseBranch)) {
        await abortMerge(cwd);
        throw new Error("Origin changed during the local merge. Retry conflict resolution.");
      }
      const files = (await inspectGit(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"])).split("\0").filter(Boolean);
      if (!files.length) throw new Error("The local merge could not be completed.");
      pendingLocalMerge = { revision, files, indexHash: await mergeIndexHash(cwd) };
    } catch (error) {
      await markTaskBlocked(root, task.id, (error as Error).message);
      return { runId, execution: "blocked" };
    }
  }
  await updateTask(root, task.id, (current) => ({
    ...current,
    ...(pendingLocalMerge ? { pendingLocalMerge } : {}),
    conflictRound: round,
    remediationStreak: streak,
    lastRemediationFingerprint: fingerprint,
    updatedAt: now()
  }));

  await advanceTaskWorkflowStep(root, task.id, "conflicts", step.id);

  await addTaskMessage(root, task.id, {
    author: "system",
    body: `Merge conflicts detected. Re-running \`${remediationStepId}\` to resolve them.`,
    stepId: step.id
  });
  await markTaskRunning(root, task.id, {});
  return scheduleAuthorRerun(
    root,
    task.id,
    pendingLocalMerge
      ? "Resolve the merge conflicts in the task worktree. Only edit these files: " + JSON.stringify(pendingLocalMerge.files) +
        ". Leave the resolutions unstaged and submit every listed path. Mission Control will check and commit the merge locally."
      : buildConflictRemediationPrompt(result, round),
    options,
    remediationStepId
  );
}
