import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { assertSafeGit, assertSafePush, safeGitArgs, taskIsolation } from "../core/agents/isolation/boundary.ts";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gitSignoffEnabled } from "../core/infra/git.ts";
import { getTask, updateTask } from "../core/tasks/store.ts";
import { listAllRuns } from "../core/tasks/runs.ts";
import { runProjectChecks } from "../core/projects/project-checks.ts";
import { runTrustedVerification, assertTrustedVerification } from "../core/review/trusted-verification.ts";
import { describeChecksOutcome, summarizeFailures, timeoutOnly } from "../core/review/checks.ts";
import { worktreePathFor } from "../core/worktrees/worktrees.ts";
import { loadWorkflow, stepModifiesRepo } from "../core/workflows/index.ts";
import { reviewBeforePushForWorkflow } from "../core/workflows/local-review.ts";
import { currentStepNeedsApproval } from "../core/workflows/run.ts";
import { assertContractChecks, assertContractPaths } from "../daemon/execution-contract.ts";
import { destinationHash } from "../daemon/author-attempt.ts";
import { mergeIndexHash } from "../daemon/local-review.ts";
import { matchesPreparedPlan } from "../daemon/steering-result.ts";
import type { AgentTurnRequest } from "./types.ts";
import { smallText } from "./small-text.ts";

const exec = promisify(execFile);
const isolatedGit = new AsyncLocalStorage<boolean>();

export class TicketChecksFailed extends Error {
  readonly checkKey: string;
  readonly timeoutOnly: boolean;

  constructor(message: string, checkKey: string, timeoutOnly = false) {
    super(message);
    this.checkKey = checkKey;
    this.timeoutOnly = timeoutOnly;
  }
}

async function git(cwd: string, signal: AbortSignal, ...args: string[]) {
  try {
    return (
      await exec("git", isolatedGit.getStore() ? safeGitArgs(["--literal-pathspecs", ...args]) : ["--literal-pathspecs", ...args], {
        cwd,
        signal,
        timeout: 60000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
      })
    ).stdout.replace(/\r?\n$/, "");
  } catch (error) {
    const lock = (error as { stderr?: string }).stderr?.split("\n").find((line) => line.includes(".lock"));
    if (lock) throw new Error(lock);
    throw new Error("Git could not complete " + args[0] + " on the ticket branch.");
  }
}

export async function ticketBranch(request: AgentTurnRequest) {
  const { harnessRoot, task } = request;
  if (
    !harnessRoot ||
    !request.runId ||
    !task.repoPath ||
    !task.branch?.startsWith("harness/") ||
    !task.workflowRun
  )
    return undefined;
  const workflow = await loadWorkflow(harnessRoot, task.workflowRun.workflowId);
  const step = workflow.steps[task.workflowRun.currentStepId];
  if (!step || step.kind !== "agent_turn" || !stepModifiesRepo(step)) return undefined;
  if (
    (await realpath(request.cwd)) !== (await realpath(worktreePathFor(harnessRoot, task)).catch(() => undefined))
  )
    return undefined;
  return task.branch;
}

async function authorized(request: AgentTurnRequest, branch: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const current = await getTask(request.harnessRoot!, request.task.id);
  if (
    !current?.workflowRun ||
    current.resolution ||
    current.blockedReason ||
    current.pausedAt ||
    current.interruptedAt ||
    current.runId !== request.runId ||
    current.branch !== branch ||
    current.repoPath !== request.task.repoPath ||
    current.workflowRun.workflowId !== request.task.workflowRun?.workflowId ||
    current.activeSteeringAttempt?.pauseRequestedAt ||
    current.activeSteeringAttempt?.scopeChange ||
    current.workflowRun.currentStepId !== request.task.workflowRun?.currentStepId ||
    !matchesPreparedPlan(request.task.workflowRun, current.workflowRun) ||
    currentStepNeedsApproval(
      await loadWorkflow(request.harnessRoot!, current.workflowRun.workflowId),
      current.workflowRun
    ) ||
    (await git(request.cwd, signal, "branch", "--show-current")) !== branch
  )
    throw new Error("Ticket branch approval has changed.");
  return current;
}

async function snapshotEdits(cwd: string, signal: AbortSignal, paths: string[], mergeFiles?: string[]) {
  const status = await git(cwd, signal, "status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z");
  const expected = new Set(paths);
  const entries = status.split("\0").filter(entry => entry &&
    (!mergeFiles || !/^[MADTC] /.test(entry) || expected.has(entry.slice(3))));
  const contents: string[] = [];
  if (!paths.length || entries.length !== paths.length || expected.size !== paths.length ||
      (mergeFiles && (mergeFiles.length !== paths.length || mergeFiles.some(file => !expected.has(file)))))
    throw new Error("The ticket worktree contains unrelated edits or the file list is incomplete.");
  for (const entry of entries) {
    const file = entry.slice(3);
    const state = entry.slice(0, 2);
    if (!expected.has(file) || !(mergeFiles
      ? ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(state)
      : [" M", " D", "??"].includes(state)))
      throw new Error("The ticket worktree contains unrelated edits. Leave them for operator review.");
    if (entry.startsWith(" D")) continue;
    const info = await lstat(path.join(cwd, file)).catch((error: NodeJS.ErrnoException) => {
      if (mergeFiles && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) continue;
    if (!info.isFile() || info.nlink !== 1) throw new Error("Submit only regular workspace files.");
    contents.push(file);
  }
  const hashes = contents.length ? await git(cwd, signal, "hash-object", "--no-filters", "--", ...contents) : "";
  return status + hashes;
}

export async function submitTicketChanges(request: AgentTurnRequest, branch: string, files: Map<string, string> | string[], signal: AbortSignal, requiredChecks: string[] = []) {
  const isolation = request.harnessRoot && await taskIsolation(request.harnessRoot, request.task.projectId, request.task.id);
  if (isolation) await assertSafeGit(request.cwd);
  return isolatedGit.run(Boolean(isolation), () => submitValidatedChanges(request, branch, files, signal, requiredChecks));
}

async function submitValidatedChanges(
  request: AgentTurnRequest,
  branch: string,
  files: Map<string, string> | string[],
  signal: AbortSignal,
  requiredChecks: string[]
) {
  const { task, cwd } = request;
  const root = request.harnessRoot!;
  if (await taskIsolation(root, task.projectId, task.id)) await assertSafeGit(cwd);
  const current = await authorized(request, branch, signal);
  const command = (...args: string[]) => git(cwd, signal, ...args);
  let pending = current.pendingNativeHandoff;
  const localMerge = current.pendingLocalMerge;
  const paths = Array.isArray(files) ? files : [...files.keys()];
  const run = (await listAllRuns(root)).find((r) => r.id === request.runId && r.taskId === task.id);
  const baseline = run?.authorBaseline;
  if (!baseline || baseline.branch !== branch || await ticketBranch(request) !== branch)
    throw new Error("The ticket workspace is no longer authorized.");
  const verifyDestination = async () => {
    if (!baseline.destinationHash || baseline.destinationHash !== await destinationHash(cwd) ||
        (pending && pending.baseline.destinationHash !== baseline.destinationHash))
      throw new Error("The ticket push destination changed or could not be verified.");
  };
  await verifyDestination();
  if (pending && (paths.length || pending.stepId !== task.workflowRun?.currentStepId ||
      pending.revision !== await command("rev-parse", "HEAD") || await command("status", "--porcelain")))
    throw new Error("The checked ticket revision changed before submission.");
  if (!pending && baseline.reviewedEdits && !Array.isArray(files)) {
    for (const edit of baseline.reviewedEdits) {
      if (files.has(edit.path)) continue;
      if (edit.hash !== null && (await smallText(path.join(cwd, edit.path))).hash !== edit.hash)
        throw new Error("A reviewed edit changed before submission.");
      if (edit.hash === null && await command("status", "--porcelain", "-z", "--", edit.path) !== " D " + edit.path + "\0")
        throw new Error("A reviewed deletion changed before submission.");
      paths.push(edit.path);
    }
  }
  const verifyMerge = async () => {
    if (localMerge && (localMerge.revision !== await command("rev-parse", "--verify", "MERGE_HEAD") ||
        localMerge.indexHash !== await mergeIndexHash(cwd))) {
      throw new Error("The local merge changed before conflict resolution was submitted.");
    }
  };
  if (!pending) await verifyMerge();
  if (!pending && !localMerge && baseline.dirty !== false && !baseline.reviewedEdits && Array.isArray(files))
    throw new Error("The ticket started with existing workspace edits. Review them before submission.");
  if (!pending && baseline.revision !== await command("rev-parse", "HEAD"))
    throw new Error("The starting ticket revision has changed.");
  await assertContractPaths(current, cwd, baseline.revision);
  const snapshot = pending ? undefined : await snapshotEdits(cwd, signal, paths, localMerge?.files);
  const verifyEdits = async () => {
    await authorized(request, branch, signal);
    if (pending) return;
    await verifyMerge();
    if (snapshot !== await snapshotEdits(cwd, signal, paths, localMerge?.files) || baseline.revision !== await command("rev-parse", "HEAD"))
      throw new Error("The ticket edits changed while checks ran.");
    if (!Array.isArray(files)) {
      for (const [file, hash] of files) {
        if ((await smallText(path.join(cwd, file))).hash !== hash)
          throw new Error("A native edit changed before submission.");
      }
    }
  };
  const checks = await runProjectChecks(root, task.projectId, cwd, request.onOutput, task.id, signal);
  signal.throwIfAborted();
  if (!checks.pass) {
    const timedOut = !pending && timeoutOnly(checks);
    if (timedOut) await verifyEdits();
    const checkResults = checks.results.map(({ name, command, status, exitCode }) => [name, command, status, exitCode]);
    const checkKey = createHash("sha256")
      .update(JSON.stringify([baseline.revision, pending?.revision, snapshot, checkResults])).digest("hex");
    throw new TicketChecksFailed(describeChecksOutcome(checks) + "\n" + summarizeFailures(checks, 4000), checkKey, timedOut);
  }
  if (requiredChecks.some(command => !checks.results.some(check =>
    check.command === command && check.status === "passed"))) {
    throw new Error("Missing execution evidence. Run each deferred command separately and confirm it passes before submitting.");
  }
  assertContractChecks(current, checks);
  await verifyEdits();
  if (!pending) {
    await command("add", "--", ...paths);
    const checkedTree = await command("write-tree");
    const signoff = await gitSignoffEnabled(cwd) ? ["--signoff"] : [];
    await authorized(request, branch, signal);
    if (localMerge) await command("commit", ...signoff, "-m", task.title);
    else await command("commit", ...signoff, "--only", "-m", task.title, "--", ...paths);
    const parents = [baseline.revision, ...(localMerge ? [localMerge.revision] : [])].join(" ");
    if (await command("rev-parse", "HEAD^{tree}") !== checkedTree ||
        await command("show", "-s", "--format=%P", "HEAD") !== parents)
      throw new Error("A hook changed the checked commit. Review the local revision before submitting.");
    pending = { stepId: task.workflowRun!.currentStepId, baseline, revision: await command("rev-parse", "HEAD"),
      checks: describeChecksOutcome(checks) };
    const recorded = pending;
    await updateTask(root, task.id, (t) => ({ ...t, pendingNativeHandoff: recorded }));
  }
  if (
    pending.stepId !== task.workflowRun!.currentStepId ||
    pending.baseline.branch !== branch ||
    pending.revision !== (await command("rev-parse", "HEAD")) ||
    (await command("status", "--porcelain"))
  ) {
    throw new Error("The checked ticket revision changed before submission.");
  }
  const evidence = await runTrustedVerification(root, task.projectId, cwd, pending.revision, false, task.id, signal);
  await assertTrustedVerification(root, task.projectId, cwd, pending.revision, evidence);
  const latest = await authorized(request, branch, signal);
  await assertContractPaths(latest, cwd, baseline.revision);
  await verifyDestination();
  const workflow = await loadWorkflow(root, task.workflowRun!.workflowId);
  const local = reviewBeforePushForWorkflow(workflow)?.authorStepId === pending.stepId;
  if (local) return { checks: describeChecksOutcome(checks), local, evidence };
  if (isolatedGit.getStore()) await assertSafePush(cwd);
  await command("push", "origin", pending.revision + ":refs/heads/" + branch);
  await updateTask(root, task.id, (t) => {
    if (t.pendingNativeHandoff?.revision !== pending.revision) return t;
    const { pendingNativeHandoff: _submitted, ...rest } = t;
    return rest;
  });
  return { checks: describeChecksOutcome(checks), local, evidence };
}
