import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getTask, updateTask } from "../../core/tasks/store.ts";
import { listAllRuns } from "../../core/tasks/runs.ts";
import { runProjectChecks } from "../../core/projects/project-checks.ts";
import { describeChecksOutcome } from "../../core/review/checks.ts";
import { worktreePathFor } from "../../core/worktrees/worktrees.ts";
import { loadWorkflow, stepModifiesRepo } from "../../core/workflows/index.ts";
import { currentStepNeedsApproval } from "../../core/workflows/run.ts";
import { matchesPreparedPlan } from "../../daemon/steering-result.ts";
import type { AgentTurnRequest } from "../types.ts";
import { smallText } from "./workspace.ts";

const exec = promisify(execFile);

async function git(cwd: string, signal: AbortSignal, ...args: string[]) {
  try {
    return (
      await exec("git", ["--literal-pathspecs", ...args], {
        cwd,
        signal,
        timeout: 60000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
      })
    ).stdout.replace(/\r?\n$/, "");
  } catch {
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

export async function authorizeWrite(
  request: AgentTurnRequest,
  branch: string,
  signal: AbortSignal,
  file: string,
  firstWrite: boolean
) {
  const current = await authorized(request, branch, signal);
  if (current.pendingNativeHandoff) throw new Error("Submit the checked revision before editing further.");
  if (
    firstWrite &&
    (await git(
      request.cwd,
      signal,
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignored=matching",
      "--",
      file
    ))
  ) {
    throw new Error("The file contains existing workspace edits. Leave them for operator review.");
  }
}

export async function submitTicketChanges(
  request: AgentTurnRequest,
  branch: string,
  files: Map<string, string>,
  signal: AbortSignal
) {
  const { task, cwd } = request;
  const root = request.harnessRoot!;
  const current = await authorized(request, branch, signal);
  const command = (...args: string[]) => git(cwd, signal, ...args);
  let pending = current.pendingNativeHandoff;
  if (!pending && !files.size) throw new Error("No native workspace edits to submit.");
  const verifyFiles = async () => {
    for (const [file, hash] of files) {
      if ((await smallText(path.join(cwd, file))).hash !== hash)
        throw new Error("A native edit changed before submission.");
    }
  };
  if (await command("diff", "--cached", "--name-only"))
    throw new Error("The ticket worktree already contains staged changes.");
  const checks = await runProjectChecks(root, task.projectId, cwd, request.onOutput);
  if (!checks.pass) throw new Error(describeChecksOutcome(checks));
  await authorized(request, branch, signal);
  if (!pending) {
    const status = await command("status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z");
    for (const entry of status.split("\0").filter(Boolean)) {
      if (!files.has(entry.slice(3)) || ![" M", "??"].includes(entry.slice(0, 2))) {
        throw new Error("The ticket worktree contains unrelated edits. Leave them for operator review.");
      }
    }
    await verifyFiles();
    const run = (await listAllRuns(root)).find((r) => r.id === request.runId && r.taskId === task.id);
    const baseline = run?.authorBaseline;
    if (!baseline || baseline.revision !== (await command("rev-parse", "HEAD")))
      throw new Error("The starting ticket revision has changed.");
    const paths = [...files.keys()];
    await command("add", "--", ...paths);
    await command("commit", "--only", "-m", task.title, "--", ...paths);
    pending = { stepId: task.workflowRun!.currentStepId, baseline, revision: await command("rev-parse", "HEAD") };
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
  await authorized(request, branch, signal);
  await command("push", "origin", pending.revision + ":refs/heads/" + branch);
  await updateTask(root, task.id, (t) => {
    if (t.pendingNativeHandoff?.revision !== pending.revision) return t;
    const { pendingNativeHandoff: _submitted, ...rest } = t;
    return rest;
  });
  return describeChecksOutcome(checks) + "\nSubmitted the ticket branch " + branch + ".";
}
