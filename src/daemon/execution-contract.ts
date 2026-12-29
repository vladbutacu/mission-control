import { checkContractPaths } from "../core/workflows/execution-contract.ts";
import { contractKey, reviewPlanArtifact } from "../core/workflows/review-policy.ts";
import type { HarnessTask } from "../core/types.ts";
import type { CheckSummary } from "../core/review/checks.ts";
import { inspectGit } from "./author-attempt.ts";
import { defaultBaseBranch, originBaseRef } from "../core/worktrees/base.ts";

async function contractBaseRef(cwd: string): Promise<string> {
  const branch = await defaultBaseBranch(cwd);
  if (branch === await inspectGit(cwd, ["branch", "--show-current"])) {
    throw new Error("Cannot identify the repository base for the execution contract.");
  }
  return originBaseRef(cwd, branch);
}

export async function executionContractBase(cwd: string): Promise<string> {
  return inspectGit(cwd, ["merge-base", "HEAD", await contractBaseRef(cwd)]);
}

async function comparisonRevision(cwd: string): Promise<string> {
  const comparison = await executionContractBase(cwd);
  const merge = await inspectGit(cwd, ["rev-parse", "--verify", "MERGE_HEAD"]).catch(() => undefined);
  if (!merge) return comparison;
  const ref = await contractBaseRef(cwd);
  try {
    await inspectGit(cwd, ["merge-base", "--is-ancestor", merge, ref]);
    return merge;
  } catch {
    throw new Error("The in-progress merge is not from the repository base.");
  }
}

export function approvedContract(task: HarnessTask) {
  const run = task.workflowRun;
  const contract = run?.executionContract;
  if (!contract) {
    if (run?.planDecision?.contractKey) throw new Error("The approved execution contract is missing.");
    return undefined;
  }
  const decision = run.planDecision;
  if (!decision || decision.status !== "approved" || decision.version !== reviewPlanArtifact(run)?.version ||
      decision.policyRevision !== run.reviewPolicy?.revision || decision.contractKey !== contractKey(contract)) {
    throw new Error("The execution contract needs renewed plan approval.");
  }
  return contract;
}

export async function assertContractPaths(task: HarnessTask, cwd: string, base: string): Promise<void> {
  const contract = approvedContract(task);
  if (!contract) return;
  const anchor = task.workflowRun?.executionContractBaseRevision ?? base;
  const comparison = await comparisonRevision(cwd);
  try {
    await inspectGit(cwd, ["merge-base", "--is-ancestor", anchor, comparison]);
  } catch {
    throw new Error("The execution contract base changed. Renew plan approval before delivery.");
  }
  const changed = await inspectGit(cwd, ["diff", "--name-only", "--no-renames", "-z", comparison, "--"]);
  const untracked = await inspectGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const files = [...new Set((changed + "\0" + untracked).split("\0").filter(Boolean))];
  const rejected = checkContractPaths(contract, files);
  if (rejected.length) throw new Error("Changes outside the approved execution contract:\n" +
    rejected.map(file => JSON.stringify(file)).join("\n") + "\nRevert these changes or request renewed plan approval.");
}

export function assertContractChecks(task: HarnessTask, checks: CheckSummary): void {
  const contract = approvedContract(task);
  if (!contract) return;
  const missing = contract.verification.filter(command =>
    !checks.results.some(result => result.command === command && result.status === "passed"));
  if (missing.length) throw new Error("Required contract verification did not pass: " + missing.join(", "));
}

export async function assertContractDelivery(task: HarnessTask, cwd: string): Promise<void> {
  const contract = approvedContract(task);
  if (!contract) return;
  const proof = task.validatedAuthorRevision?.contractProof;
  if (!proof || proof.key !== contractKey(contract) || proof.baseRevision !== task.workflowRun?.executionContractBaseRevision) throw new Error("The validated revision lacks evidence for the approved execution contract.");
  await assertContractPaths(task, cwd, proof.baseRevision);
}
