import { attemptLineage } from "./job-identity.ts";
import { failedMissionTool } from "../mcp/tool-outcome.ts";
import { checkCommit, commitAttempt, guardedCommit } from "../core/infra/commit.ts";
import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { ensureDir, readJsonFile, writeJsonFile } from "../core/infra/fs.ts";
import { listProposalTasks } from "../core/proposals/proposals.ts";
import { createRun, listAllRuns, updateRun } from "../core/tasks/runs.ts";
import { resolveOperationLaunch } from "../core/agents/config/operation-launch.ts";
import { resolveStepExtensions } from "../core/agents/extensions/launch.ts";
import { resolveRunIdentityFromRouting } from "../core/agents/config/run-identity.ts";
import { markPoolExhaustedFromFailure } from "../core/agents/config/usage-store.ts";
import type { ModelPoolId, ToolId, HarnessTask } from "../core/types.ts";
import { clearInflightTurn, registerInflightTurn } from "../runtime/sessions.ts";
import { createAgentRunner } from "../runners/index.ts";
import type { AgentRunner } from "../runners/types.ts";

export const AUTONOMY_AGENT_STALE_LOCK_MS = 30 * 60 * 1000;

export interface AutonomyAgentState {
  lastRunAt?: string;
  sessionId?: string;
  sessionAgent?: ToolId;
  sessionModelPool?: ModelPoolId;
  turnCount?: number;
  /** ISO timestamp; set before agent spawn, cleared after turn completes. */
  runningSince?: string;
  runningAttempt?: string;
}

export type AutonomyAgentLockResult =
  | { acquired: true }
  | { acquired: false; activeRunId?: string };

export interface AutonomyAgentTurnResult {
  runId: string;
  status: "completed" | "blocked";
  summary: string;
  proposalsCreated: number;
}

export interface AutonomyAgentJobSpec {
  taskId: string;
  jobId?: string;
  taskTitle: string;
  projectId?: string;
  repoPath?: string;
  stateFileName: string;
  skipSummary: string;
  completedSummary: (turnNumber: number, proposalsCreated: number, extra?: string) => string;
  blockedSummary: (reason: string) => string;
  buildContext: (root: string) => Promise<string>;
  buildPrompt: (context: string) => string;
  /** Return a summary to exit before spawning an agent. */
  preflight?: (root: string) => Promise<string | null>;
  /** Advance review cursors only when the agent completed its work. */
  afterTurn?: (root: string) => Promise<void>;
}

export interface RunAutonomyAgentOptions {
  runner?: AgentRunner;
}

function now(): string {
  return new Date().toISOString();
}

function statePath(root: string, fileName: string): string {
  return path.join(root, "data", "state", fileName);
}

async function readState(root: string, fileName: string): Promise<AutonomyAgentState> {
  return readJsonFile<AutonomyAgentState>(root, statePath(root, fileName), {});
}

async function writeState(root: string, fileName: string, state: AutonomyAgentState): Promise<void> {
  await writeJsonFile(root, statePath(root, fileName), state);
}

function findActiveRun(runs: Awaited<ReturnType<typeof listAllRuns>>, taskId: string) {
  return runs.find((run) => run.taskId === taskId && run.status === "running");
}

async function acquireLock(
  root: string,
  spec: Pick<AutonomyAgentJobSpec, "taskId" | "stateFileName" | "skipSummary">
): Promise<AutonomyAgentLockResult> {
  const runs = await listAllRuns(root);
  const activeRun = findActiveRun(runs, spec.taskId);
  if (activeRun) {
    console.log(`${spec.taskId} skipped: already running (${activeRun.id})`);
    return { acquired: false, activeRunId: activeRun.id };
  }

  const attempt = commitAttempt();
  const state = await readState(root, spec.stateFileName);
  if (state.runningSince) {
    const ageMs = Date.now() - Date.parse(state.runningSince);
    // A new dispatch owns this lineage exclusively, even if its predecessor died before creating a run.
    const lineage = attemptLineage(attempt);
    const superseded = lineage && attempt !== state.runningAttempt && lineage === attemptLineage(state.runningAttempt);
    if (!superseded && ageMs < AUTONOMY_AGENT_STALE_LOCK_MS) {
      console.log(`${spec.taskId} skipped: already running (${state.runningSince})`);
      return { acquired: false };
    }
  }

  const { runningAttempt: _old, ...rest } = state;
  await writeState(root, spec.stateFileName, { ...rest, runningSince: now(), ...(attempt ? { runningAttempt: attempt } : {}) });
  return { acquired: true };
}

async function releaseLock(root: string, stateFileName: string): Promise<void> {
  const state = await readState(root, stateFileName);
  if (!state.runningSince || state.runningAttempt !== commitAttempt()) return;
  const { runningSince: _active, runningAttempt: _attempt, ...released } = state;
  await writeState(root, stateFileName, released);
}

export async function runAutonomyAgentTurn(
  root: string,
  spec: AutonomyAgentJobSpec,
  options?: RunAutonomyAgentOptions
): Promise<AutonomyAgentTurnResult> {
  const lock = await acquireLock(root, spec);
  if (!lock.acquired) {
    return {
      runId: lock.activeRunId ?? "",
      status: "completed",
      proposalsCreated: 0,
      summary: spec.skipSummary
    };
  }

  try {
    if (spec.preflight) {
      const earlySummary = await spec.preflight(root);
      if (earlySummary) {
        return { runId: "", status: "completed", proposalsCreated: 0, summary: earlySummary };
      }
    }

    const operation = spec.projectId && spec.jobId
      ? `autonomy:${spec.projectId}:${spec.jobId}` : spec.taskId;
    let launch;
    try {
      launch = await resolveOperationLaunch(root, operation, { autoFallback: true });
    } catch (error) {
      return { runId: "", status: "blocked", proposalsCreated: 0, summary: (error as Error).message };
    }
    const agent = launch.tool.id;
    const extensions = await resolveStepExtensions({ root, toolId: agent });
    const state = await readState(root, spec.stateFileName);
    const proposalsBefore = (await listProposalTasks(root)).length;
    const context = await spec.buildContext(root);
    const prompt = spec.buildPrompt(context) +
      "\n\nThis unattended review has read-only Mission Control access. Report proposed writes instead of filing them. " +
      "If a required action needs approval or a required tool is unavailable, start your reply with NEEDS_APPROVAL " +
      "and include the action and supporting evidence.";
    const startedAt = now();
    const turnNumber = (state.turnCount ?? 0) + 1;
    const modelPool: ModelPoolId = launch.pool.id;
    console.log(`autonomy: ${spec.taskId} -> ${agent}/${modelPool} (turn ${turnNumber})`);

    const resolvedIdentity = await resolveRunIdentityFromRouting(root, agent, modelPool);

    await checkCommit();
    const attempt = commitAttempt();
    const run = await createRun(root, {
      ...(attempt ? { autonomyAttempt: { id: attempt, stateFileName: spec.stateFileName } } : {}),
      taskId: spec.taskId,
      taskTitle: spec.taskTitle,
      ...(spec.projectId !== undefined ? { projectId: spec.projectId } : {}),
      agent,
      status: "running",
      startedAt,
      artifacts: ["prompt.md", "summary.md", "log.txt"],
      modelPoolId: modelPool,
      ...(launch.effort ? { effort: launch.effort } : {}),
      ...(resolvedIdentity ? { resolvedIdentity } : {})
    });

    const runDir = path.join(root, "data", "runs", run.id);
    await ensureDir(root, runDir);
    const logPath = path.join(runDir, "log.txt");
    await writeFile(path.join(runDir, "prompt.md"), prompt, "utf8");
    await writeFile(logPath, "", "utf8");

    const stubTask: HarnessTask = {
      id: spec.taskId,
      title: spec.taskTitle,
      description: prompt,
      agent,
      ...(launch.effort ? { effort: launch.effort } : {}),
      source: "autonomy",
      links: [],
      targets: [],
      messages: [],
      startedAt,
      createdAt: startedAt,
      updatedAt: startedAt,
      turnCount: turnNumber,
      ...(spec.projectId !== undefined ? { projectId: spec.projectId } : {}),
      ...(spec.repoPath !== undefined ? { repoPath: spec.repoPath } : {})
    };

    const runner = options?.runner ?? createAgentRunner(agent, launch);
    const canResume =
      state.sessionAgent === agent &&
      (state.sessionModelPool ?? undefined) === modelPool &&
      Boolean(state.sessionId);
    await checkCommit();
    registerInflightTurn(spec.taskId, runner, run.id);
    let result;
    try {
      result = await runner.runTurn({
      mode: "plan",
      task: stubTask,
      prompt,
      cwd: spec.projectId && spec.repoPath ? spec.repoPath : runDir,
      turnNumber,
      ...(canResume && state.sessionId !== undefined ? { sessionId: state.sessionId } : {}),
      harnessRoot: root,
      runId: run.id,
      runDir,
      enabledExtensionIds: extensions.enabledIds,
      extensionEntries: extensions.entries,
      onOutput: (chunk) => {
        void appendFile(logPath, chunk).catch(() => {});
      }
    });
    } finally {
      clearInflightTurn(spec.taskId, run.id);
    }

    const approval = result.reply.search(/^[ \t]*NEEDS_APPROVAL\b/m);
    const failure = failedMissionTool(result.rawLog) ??
      (approval >= 0 ? result.reply.slice(approval, approval + 500).trim() : undefined);
    if (failure && !result.blockedReason) result = { ...result, blockedReason: failure };
    const completedAt = now();
    const reply = result.reply.trim() || result.blockedReason || "(no reply)";
    await guardedCommit(() => writeFile(path.join(runDir, "summary.md"), `${reply}\n`, "utf8"));

    const status = result.exitCode === 0 && !result.blockedReason ? "completed" : "blocked";
    if (status === "blocked") {
      await markPoolExhaustedFromFailure(root, agent, modelPool, result.blockedReason);
    }
    await updateRun(root, run.id, {
      status,
      completedAt,
      command: result.command,
      exitCode: result.exitCode,
      ...(result.blockedReason !== undefined ? { blockedReason: result.blockedReason } : {}),
      artifacts: ["prompt.md", "summary.md", "log.txt"]
    });

    const sessionId =
      status === "completed"
        ? (result.sessionId ?? (canResume ? state.sessionId : undefined))
        : undefined;
    await writeState(root, spec.stateFileName, {
      lastRunAt: completedAt,
      ...(sessionId !== undefined ? { sessionId } : {}),
      sessionAgent: agent,
      sessionModelPool: modelPool,
      turnCount: turnNumber
    });

    if (status === "completed" && spec.afterTurn) {
      await checkCommit();
      await spec.afterTurn(root);
    }

    const proposalsAfter = (await listProposalTasks(root)).length;
    const proposalsCreated = Math.max(0, proposalsAfter - proposalsBefore);

    return {
      runId: run.id,
      status,
      proposalsCreated,
      summary:
        status === "completed"
          ? spec.completedSummary(turnNumber, proposalsCreated)
          : spec.blockedSummary(result.blockedReason ?? `exit ${result.exitCode}`)
    };
  } finally {
    await releaseLock(root, spec.stateFileName);
  }
}
