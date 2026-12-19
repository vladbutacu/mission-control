import { checkCommit } from "../core/infra/commit.ts";
import { withIssueClosureLock } from "../core/tasks/execution-state.ts";
import { isDeepStrictEqual } from "node:util";
import { getConnectorAccessToken } from "./connections.ts";
import { resolveIssueConnection } from "./store.ts";
import { readIssueState, closeIssue } from "./issue-closure-provider.ts";
import { adoptLegacyIssueLinks } from "./legacy-issue-links.ts";
import type { ConnectorVault } from "./vault/types.ts";
import type { AutonomyRunResult } from "../autonomy/job-types.ts";
import { EntityNotFoundError } from "../core/tasks/errors.ts";
import { listAllRuns } from "../core/tasks/runs.ts";
import { isMergePending } from "../core/tasks/status.ts";
import { getTask, listTasks, updateTask } from "../core/tasks/store.ts";
import type { HarnessTask, UpstreamIssue } from "../core/types.ts";
import { abortInflightTurn, listInflightTaskIds } from "../runtime/sessions.ts";

function sameSource(current: HarnessTask, source: UpstreamIssue): boolean {
  const link = current.upstream;
  return link?.provider === source.provider && link.project === source.project && link.id === source.id &&
    link.connectionId === source.connectionId && link.url === source.url;
}

async function applyClosure(root: string, task: HarnessTask, source: UpstreamIssue): Promise<void> {
  const inflight = new Set(listInflightTaskIds());
  const running = !task.resolution && (await listAllRuns(root)).some(run => run.taskId === task.id && run.status === "running");
  const now = new Date().toISOString();
  let activeRunId: string | undefined;
  const updated = await updateTask(root, task.id, current => {
    if (!sameSource(current, source)) return current;
    const { error: _error, ...link } = current.upstream!;
    const upstream = { ...link, closedAt: link.closedAt ?? now };
    if (current.resolution) return { ...current, upstream, updatedAt: now };
    const attempt = current.activeSteeringAttempt;
    if (running || inflight.has(current.id) || attempt?.phase === "open" || attempt?.phase === "settling") {
      activeRunId = attempt?.runId ?? current.runId;
      return {
        ...current, upstream, pausedAt: current.pausedAt ?? now, updatedAt: now,
        ...(attempt?.phase === "open" ? { activeSteeringAttempt: { ...attempt, pauseRequestedAt: attempt.pauseRequestedAt ?? now } } : {})
      };
    }
    return { ...current, upstream, resolution: "cancelled", completedAt: now, updatedAt: now };
  });
  if (!updated.resolution && updated.pausedAt && activeRunId) abortInflightTurn(task.id, activeRunId, true);
}

function needsReconciliation(task: HarnessTask): boolean {
  if (!task.upstream || (task.resolution && task.resolution !== "completed")) return false;
  return !task.upstream.closedAt || !task.resolution;
}

interface ReconcileOptions {
  vault?: ConnectorVault;
  fetchImpl?: typeof fetch;
}

async function clearIssueError(root: string, taskId: string, source: UpstreamIssue): Promise<void> {
  if (!source.error) return;
  await updateTask(root, taskId, current => {
    if (!sameSource(current, source)) return current;
    const { error: _error, ...upstream } = current.upstream!;
    return { ...current, upstream };
  });
}

async function reconcileTicket(
  root: string, task: HarnessTask, options: ReconcileOptions
): Promise<boolean> {
  const source = task.upstream!;
  if (source.closedAt) {
    await applyClosure(root, task, source);
    return true;
  }
  const selected = await resolveIssueConnection(root, source.provider, source.connectionId);
  if (!selected) throw new Error(`Select a connected ${source.provider} account to sync this ticket.`);
  const token = await getConnectorAccessToken(selected.id, { root, ...options });
  if (!token) throw new Error(`Connect ${source.provider} to sync this ticket`);
  async function checkOwner() {
    const current = await resolveIssueConnection(root, source.provider, source.connectionId);
    if (!isDeepStrictEqual(current, selected)) throw new Error("This ticket’s account changed during sync.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  await checkOwner();
  const remote = await readIssueState(source, token, fetchImpl);
  await checkOwner();
  if (!remote.closed) {
    if (task.resolution !== "completed" || isMergePending(task)) {
      await clearIssueError(root, task.id, source);
      return false;
    }
    return withIssueClosureLock(root, task.id, async () => {
      const current = await getTask(root, task.id);
      if (!current || !sameSource(current, source) || current.resolution !== "completed" ||
          current.upstream?.closedAt || isMergePending(current)) return false;
      await closeIssue(source, remote, token, fetchImpl, async () => {
        await checkOwner();
        await checkCommit();
      });
      await applyClosure(root, current, source);
      return true;
    });
  }
  await applyClosure(root, task, source);
  return true;
}

async function recordIssueError(root: string, task: HarnessTask, error: unknown): Promise<void> {
  const source = task.upstream!;
  const message = error instanceof Error ? error.message : "Issue sync failed";
  if (source.error === message) return;
  try {
    await updateTask(root, task.id, current => sameSource(current, source) && needsReconciliation(current)
      ? { ...current, upstream: { ...current.upstream!, error: message } } : current);
  } catch (writeError) {
    if (!(writeError instanceof EntityNotFoundError)) throw writeError;
  }
}

export async function reconcileLinkedIssues(root: string, options: ReconcileOptions = {}): Promise<AutonomyRunResult> {
  await adoptLegacyIssueLinks(root);
  const tasks = (await listTasks(root)).filter(needsReconciliation);
  let failed = 0;
  let closed = 0;
  for (const task of tasks) {
    try {
      if (await reconcileTicket(root, task, options)) closed++;
    } catch (error) {
      if (error instanceof EntityNotFoundError) continue;
      failed++;
      await recordIssueError(root, task, error);
    }
  }
  return {
    jobId: "linked-issue-sync",
    status: failed ? "blocked" : "completed",
    proposalsCreated: 0,
    summary: `Checked ${tasks.length} linked tickets. Closed ${closed}. Pending retry ${failed}.`
  };
}
