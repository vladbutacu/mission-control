import { runTrustedVerification, assertTrustedVerification } from "../core/review/trusted-verification.ts";
import { assertContractChecks, assertContractPaths } from "./execution-contract.ts";
import { createHash } from "node:crypto";
import { safeGit } from "../core/infra/git.ts";
import { runProjectChecks } from "../core/projects/project-checks.ts";
import { describeChecksOutcome } from "../core/review/checks.ts";
import type { BaseMergeResult } from "../core/review/merge-conflicts.ts";
import { updateTask } from "../core/tasks/tasks.ts";
import type { HarnessTask } from "../core/types.ts";
import type { PreparedWorkspace } from "../core/worktrees/worktrees.ts";
import { destinationHash, inspectAuthorAttempt, inspectGit, remoteRevision } from "./author-attempt.ts";

type Candidate = NonNullable<HarnessTask["validatedAuthorRevision"]>;

export async function assertLocalCandidate(workspace: PreparedWorkspace, candidate: Candidate) {
  const { localReview } = candidate;
  const actual = await inspectAuthorAttempt(workspace);
  if (!localReview || actual.branch !== candidate.branch || actual.revision !== candidate.revision ||
      localReview.destinationHash !== await destinationHash(workspace.cwd) ||
      (await inspectGit(workspace.cwd, ["status", "--porcelain"])) ||
      await safeGit(workspace.cwd, ["rev-parse", "--verify", "MERGE_HEAD"])) {
    throw new Error("The checked local revision or its push destination changed.");
  }
  return actual;
}

export async function mergeIndexHash(cwd: string): Promise<string> {
  const index = await inspectGit(cwd, ["ls-files", "--stage", "-z"]);
  return createHash("sha256").update(index).digest("hex");
}

export async function recordLocalReviewBase(
  root: string, task: HarnessTask, workspace: PreparedWorkspace, result: BaseMergeResult
): Promise<void> {
  const previous = task.validatedAuthorRevision;
  const localReview = previous?.localReview;
  if (!previous || !localReview) throw new Error("Local review requires a checked author revision.");
  const { cwd } = workspace;
  const base = { branch: result.baseBranch, revision: await inspectGit(cwd, ["rev-parse", "--verify", result.baseRef]) };
  if (base.revision !== await remoteRevision(cwd, base.branch)) {
    throw new Error("Origin changed while the local base was being reconciled. Retry conflict resolution.");
  }
  const [revision, ...parents] = (await inspectGit(cwd, ["rev-list", "--parents", "-1", "HEAD"])).split(" ");
  if (!revision || (result.status === "merged_clean"
    ? parents.join(" ") !== previous.revision + " " + base.revision
    : revision !== previous.revision)) {
    throw new Error("Base reconciliation did not preserve the checked author revision.");
  }
  const verificationEvidence = await runTrustedVerification(root, task.projectId, cwd, revision, false, task.id);
  await assertTrustedVerification(root, task.projectId, cwd, revision, verificationEvidence);
  const candidate = {
    ...previous, revision, checks: revision === previous.revision ? previous.checks : "",
    ...(verificationEvidence ? { verificationEvidence } : {}),
    localReview: { ...localReview, base }
  };
  await assertLocalReviewTarget(workspace, candidate);
  if (candidate.contractProof) await assertContractPaths(task, workspace.cwd, candidate.contractProof.baseRevision);
  const saved = await updateTask(root, task.id, (current) => {
    if (current.resolution || current.blockedReason || current.pausedAt || current.interruptedAt ||
        current.workflowRun?.currentStepId !== task.workflowRun?.currentStepId ||
        current.validatedAuthorRevision?.revision !== previous.revision) return current;
    return { ...current, validatedAuthorRevision: candidate };
  });
  if (saved.validatedAuthorRevision?.revision !== revision || saved.validatedAuthorRevision.localReview?.base?.revision !== base.revision) {
    throw new Error("The task changed while the local base was being reconciled.");
  }
  if (candidate.checks) return;
  const outcome = await runProjectChecks(root, task.projectId, cwd, undefined, task.id);
  const checks = describeChecksOutcome(outcome);
  assertContractChecks(task, outcome);
  if (!outcome.pass) throw new Error(checks);
  await assertLocalReviewTarget(workspace, candidate);
  const checked = await updateTask(root, task.id, (current) => {
    if (current.resolution || current.blockedReason || current.pausedAt || current.interruptedAt ||
        current.workflowRun?.currentStepId !== task.workflowRun?.currentStepId ||
        current.validatedAuthorRevision?.revision !== candidate.revision) return current;
    return { ...current, validatedAuthorRevision: { ...candidate, checks } };
  });
  if (checked.validatedAuthorRevision?.revision !== candidate.revision || checked.validatedAuthorRevision?.checks !== checks) {
    throw new Error("The task changed while local merge checks ran.");
  }
}

export async function assertLocalReviewTarget(workspace: PreparedWorkspace, candidate: Candidate) {
  const actual = await assertLocalCandidate(workspace, candidate);
  const local = candidate.localReview;
  if (!local?.base || actual.remoteRevision !== local.remoteRevision ||
      await safeGit(workspace.cwd, ["merge-base", local.base.revision, candidate.revision]) !== local.base.revision) {
    throw new Error("The local review requires the checked candidate and its reconciled base.");
  }
  return local.base;
}

export async function verifiedLocalSubmission(
  workspace: PreparedWorkspace, current: HarnessTask | undefined, runId: string, stepId: string
) {
  const pending = current?.pendingNativeHandoff;
  if (!pending || current.runId !== runId || pending.stepId !== stepId || !pending.checks ||
      !pending.baseline.destinationHash || pending.revision === pending.baseline.revision) {
    throw new Error("Mission Control did not record a checked local submission for this attempt.");
  }
  const candidate = {
    branch: pending.baseline.branch, revision: pending.revision, checks: pending.checks, runId,
    localReview: { destinationHash: pending.baseline.destinationHash, remoteRevision: pending.baseline.remoteRevision }
  };
  const actual = await assertLocalCandidate(workspace, candidate);
  if (actual.remoteRevision !== candidate.localReview.remoteRevision) {
    throw new Error("The remote task branch changed before local review.");
  }
  return candidate;
}
