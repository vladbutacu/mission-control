import { DiscoverySuperseded } from "../../connectors/discovery-coverage.ts";
import { publishScheduledLists, scheduledList } from "./clickup-pages.ts";
import { resolveGitTopLevel, withProjectRegistryLock } from "../../core/projects/registry.ts";
import { createHash } from "node:crypto";
import { checkCommit, commitAttempt } from "../../core/infra/commit.ts";
import {
  EnrollmentChanged, syncEnrollment, syncOwners, type ClickUpSyncDeps, type ClickUpSyncOptions
} from "./clickup-enrollments.ts";
import {
  ClickUpApiError,
  ClickUpRateLimitError,
  createClickUpComment,
  requestClickUp,
  describeNetworkError,
  isTransientNetworkError,
  updateClickUpTaskStatus,
  type ClickUpTaskSummary
} from "../../connectors/providers/clickup-client.ts";
import { clickupRequests, clickupSignal } from "../../connectors/clickup-automation.ts";
import { automationSources, enrolledFor, type AutomationSource } from "../../connectors/automation-sources.ts";
import {
  getClickUpSyncState,
  reconcileComment,
  listSubscribedClickUpListIds,
  updateClickUpSyncState,
  type ClickUpSyncedTask
} from "../../connectors/providers/clickup-sync-state.ts";
import { readIssueDependencies } from "../../connectors/issue-dependencies.ts";
import { backlogReadiness } from "../../connectors/issue-readiness.ts";
import { pickupLinkedIssue } from "../../connectors/issue-discovery.ts";
import { resolveEffectiveIssueProject } from "../../connectors/project-issue-binding.ts";
import { getConnection } from "../../connectors/store.ts";
import { appendTaskMessages } from "../../core/tasks/messages.ts";
import { createTask, getTask } from "../../core/tasks/tasks.ts";
import { effectivePmStatus } from "../../core/tasks/status.ts";
import { loadWorkflow } from "../../core/workflows/index.ts";
import {
  importClickUpAttachments, syncTaskAttachments
} from "../../connectors/providers/clickup-attachments.ts";
import type { AutonomyRunResult } from "../job-types.ts";
import type { AutonomyJobContext } from "../registry.ts";
import type { CreateTaskInput, HarnessTask, PmStatus, UpstreamIssue } from "../../core/types.ts";

interface SyncStats {
  lists: number;
  tasks: number;
  created: number;
  comments: number;
  outbound: number;
  /** Tasks whose comment fetch failed transiently even after retries and were
   * deferred to the next polling interval rather than aborting the sync. */
  commentFetchFailures: number;
}

class ClickUpReadFailure extends Error {}

async function providerRead<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ClickUpApiError || isTransientNetworkError(error)) {
      throw new ClickUpReadFailure("ClickUp read failed.", { cause: error });
    }
    throw error;
  }
}

export async function runClickUpTicketSync(
  root: string,
  options?: AutonomyJobContext | ClickUpSyncOptions
): Promise<AutonomyRunResult> {
  const syncOptions = isClickUpSyncOptions(options) ? options : {};
  const owners = await syncOwners(root, syncOptions);
  if (!owners.length) return blocked("ClickUp sync blocked: no connected ClickUp token.");
  const stats = emptyStats();
  let failure: string | undefined;
  for (const id of owners) {
    try {
      let incomplete = false;
      const finished: Array<() => Promise<void>> = [];
      const batches: { options: ClickUpSyncDeps; tasks: ClickUpTaskSummary[] }[] = [];
      const memberships = new Map<string, Set<string>>();
      // Establish all list memberships before admitting new work from any one list.
      await syncEnrollment(root, id, syncOptions, async options => {
        const tasks = await providerRead(scheduledList(root, options, finished));
        if (!tasks) {
          incomplete = true;
          return;
        }
        for (const task of tasks) {
          const lists = memberships.get(task.id) ?? new Set<string>();
          lists.add(options.listId);
          memberships.set(task.id, lists);
        }
        batches.push({ options, tasks });
      });
      if (incomplete) {
        failure = "ClickUp list scan incomplete. The next sync will resume it.";
        continue;
      }
      await publishScheduledLists(root, batches);
      for (const clear of finished) await clear();
      for (const { options, tasks } of batches) await syncList(root, options, stats, tasks, memberships);
    } catch (caught) {
      if (caught instanceof DiscoverySuperseded) continue;
      const error = caught instanceof ClickUpReadFailure ? caught.cause : caught;
      if (error instanceof EnrollmentChanged) {
        failure = "ClickUp enrollment unavailable or changed.";
      } else if (error instanceof ClickUpRateLimitError) {
        failure = "ClickUp sync rate limited by ClickUp; retry on the next polling interval.";
      } else if (caught instanceof ClickUpReadFailure && (commitAttempt() || owners.length > 1)) {
        failure = "ClickUp could not read one or more accounts. Sync will retry on the next polling interval.";
      } else if ((commitAttempt() || owners.length > 1) && isRejection(error)) {
        failure = `ClickUp rejected the request (HTTP ${error.status}).`;
      } else {
        throw error;
      }
    }
  }
  if (failure) return blocked(failure);
  if (!stats.lists) return completed("ClickUp sync completed: no subscribed lists.", stats);
  return completed(
    `ClickUp sync completed: lists ${stats.lists}, tasks ${stats.tasks}, created ${stats.created}, comments ${stats.comments}, outbound ${stats.outbound}.`,
    stats
  );
}

function isRejection(error: unknown): error is ClickUpApiError {
  return error instanceof ClickUpApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

function isClickUpSyncOptions(options: AutonomyJobContext | ClickUpSyncOptions | undefined): options is ClickUpSyncOptions {
  return Boolean(
    options && ("token" in options || "vault" in options || "fetchImpl" in options || "integrationUserId" in options || "retry" in options)
  );
}

function emptyStats(): SyncStats {
  return { lists: 0, tasks: 0, created: 0, comments: 0, outbound: 0, commentFetchFailures: 0 };
}

async function syncList(
  root: string,
  options: ClickUpSyncDeps,
  stats: SyncStats,
  tasks: ClickUpTaskSummary[],
  memberships: Map<string, Set<string>>
): Promise<void> {
  const before = await getClickUpSyncState(root, options.connectionId);
  await options.assertCurrent();
  stats.lists += 1;
  stats.tasks += tasks.length;
  let maxUpdated = before.listCursors[options.listId] ?? "0";
  for (const task of tasks) {
    if (Number(task.date_updated ?? 0) > Number(maxUpdated)) {
      maxUpdated = task.date_updated ?? maxUpdated;
    }
    await syncClickUpTask(root, options, task, stats, memberships.get(task.id)!);
  }
  await options.assertCurrent();
  await updateClickUpSyncState(root, (state) => ({
    ...state,
    listCursors: { ...state.listCursors, [options.listId]: maxUpdated }
  }), options.connectionId);
}

async function syncClickUpTask(
  root: string,
  options: ClickUpSyncDeps,
  task: ClickUpTaskSummary,
  stats: SyncStats,
  memberships: Set<string>
): Promise<void> {
  await options.assertCurrent();
  const state = await getClickUpSyncState(root, options.connectionId);
  let existing = state.tasks[task.id];
  const previous = existing ? await getTask(root, existing.harnessTaskId) : undefined;
  if (existing && !previous) return;
  const ref = previous?.upstream;
  if (ref && (ref.provider !== "clickup" || ref.id !== task.id ||
      (ref.connectionId !== undefined && ref.connectionId !== options.connectionId))) return;
  if (existing && existing.listId !== options.listId) {
    const currentList = task.list?.id && memberships.has(task.list.id) ? task.list.id
      : memberships.size === 1 ? options.listId : undefined;
    if (memberships.has(existing.listId) || currentList !== options.listId) return;
    const before = existing;
    const updated = await updateClickUpSyncState(root, current => {
      const linked = current.tasks[task.id];
      if (linked?.harnessTaskId !== before.harnessTaskId || linked.listId !== before.listId) return current;
      return { ...current, tasks: { ...current.tasks, [task.id]: { ...linked, listId: currentList } } };
    }, options.connectionId);
    existing = updated.tasks[task.id];
    if (!existing || existing.harnessTaskId !== before.harnessTaskId || existing.listId !== currentList) return;
  }
  const retiredAt = previous?.upstream?.closedAt ?? (previous?.resolution === "cancelled" ? previous.completedAt : undefined);
  const account = await getConnection(root, options.connectionId);
  if (!account) throw new EnrollmentChanged();
  const sources = await automationSources(root, account);
  const eligibleSources = sources.filter(row => memberships.has(row.source) && enrolledFor(row, account, row.source));
  const upstream = {
    provider: "clickup" as const, id: task.id, url: task.url ?? `https://app.clickup.com/t/${encodeURIComponent(task.id)}`,
    connectionId: options.connectionId, listId: task.list?.id && memberships.has(task.list.id) ? task.list.id : options.listId,
    listIds: [...memberships].sort()
  };
  if (existing && previous && !retiredAt) {
    if (eligibleSources.length) stats.comments += await importNewTriggeredComments(root, existing, previous, upstream, eligibleSources, options, stats);
    stats.outbound += await pushOutbound(root, options, task.id, existing);
    await syncTaskAttachments(root, options, task.id, existing.harnessTaskId);
    return;
  }
  let retiredTime = retiredAt ? Date.parse(retiredAt) : undefined;
  const read = automationFetch(options);
  let source: AutomationSource | undefined;
  let signal: Awaited<ReturnType<typeof clickupSignal>>;
  for (const candidate of eligibleSources) {
    signal = await readAutomation(() => clickupSignal(upstream, candidate, options.token, retiredTime, read, options.integrationUserId), stats);
    if (signal) { source = candidate; break; }
  }
  if (!source || !signal) return;
  const selectedSource = source;
  const selectedSignal = signal;
  const description = task.markdown_description ?? task.text_content ?? task.description ?? "";
  const triggerComment = selectedSignal.kind === "@mc comment"
    ? (await readAutomation(() => clickupRequests(upstream, selectedSource, options.token, read, options.integrationUserId), stats))?.find(c => c.id === selectedSignal.id)
    : undefined;
  const url = upstream.url;
  await options.assertCurrent();
  const project = await resolveEffectiveIssueProject(root, account, upstream);
  if (!project) return;
  const assignment = { projectId: project.id, repoPath: project.repoPath };
  const dependencies = await readIssueDependencies(upstream, options.token, options.fetchImpl, AbortSignal.timeout(15000),
    await listSubscribedClickUpListIds(root, options.connectionId));
  if (backlogReadiness({ ...upstream, dependencies }).readiness !== "ready") return;
  const input: CreateTaskInput = {
    reviewPreference: "plan_and_final",
    title: task.name,
    description: buildHarnessTaskDescription(task, description, triggerComment),
    source: "clickup",
    upstream: {
      ...upstream, dependencies,
      ...(triggerComment ? { triggerCommentId: triggerComment.id } : {})
    },
    links: [{ label: `ClickUp ${task.id}`, url }],
    ...assignment,
    targets: [{ raw: `@${assignment.repoPath}`, path: assignment.repoPath, kind: "directory" }]
  };
  const created = await pickupLinkedIssue(root, input, {
    restartClosed: latest => {
      // Manual discovery can retire a newer ticket before the scheduled link catches up.
      retiredTime = Date.parse(latest.upstream?.closedAt ?? latest.completedAt ?? "");
      return !!triggerComment && Number(triggerComment.date) > retiredTime;
    },
    create: () => withProjectRegistryLock(root, async () => {
      await options.assertCurrent();
      const currentAccount = await getConnection(root, options.connectionId);
      if (!currentAccount) throw new EnrollmentChanged();
      const currentSource = (await automationSources(root, currentAccount)).find(row => row.revision === selectedSource.revision &&
        enrolledFor(row, currentAccount, row.source));
      if (!currentSource) throw new EnrollmentChanged();
      const confirmed = await clickupSignal(upstream, currentSource, options.token, retiredTime, read, options.integrationUserId);
      if (!confirmed || confirmed.id !== selectedSignal.id || confirmed.kind !== selectedSignal.kind) throw new EnrollmentChanged();
      const current = await resolveEffectiveIssueProject(root, currentAccount, upstream);
      if (!current || current.id !== assignment.projectId || current.repoPath !== assignment.repoPath ||
          resolveGitTopLevel(current.repoPath) !== current.repoPath) throw new EnrollmentChanged();
      const attachments = await importClickUpAttachments(root, options, task.id);
      return createTask(root, { ...input, ...(attachments.length ? { attachmentIds: attachments.map(a => a.id) } : {}) });
    })
  });
  if (created.resolution || created.upstream?.closedAt) return;
  const synced: ClickUpSyncedTask = {
    clickUpTaskId: task.id,
    harnessTaskId: created.id,
    listId: options.listId,
    ...(task.url ? { taskUrl: task.url } : {}),
    ...(task.date_updated ? { lastSeenUpdatedAt: task.date_updated } : {}),
    importCommentsAfter: String(retiredTime ?? 0),
    triggerSource: created.upstream?.triggerCommentId ? "comment" : "description"
  };
  const saved = await updateClickUpSyncState(root, current => {
    if (current.tasks[task.id]?.harnessTaskId !== existing?.harnessTaskId) return current;
    return { ...current, tasks: { ...current.tasks, [task.id]: synced } };
  }, options.connectionId);
  const linked = saved.tasks[task.id];
  if (!linked || linked.harnessTaskId !== created.id) return;
  stats.comments += await importNewTriggeredComments(root, linked, created, upstream, eligibleSources, options, stats);
  stats.created += 1;
}

function buildHarnessTaskDescription(
  task: ClickUpTaskSummary,
  body: string,
  triggerComment?: { id: string; text: string }
): string {
  const upstream = [`ClickUp task: ${task.id}`, ...(task.url ? [`URL: ${task.url}`] : [])].join("\n");
  const commentBlock = triggerComment
    ? `\n\n## ClickUp trigger comment ${triggerComment.id}\n\n${triggerComment.text}`
    : "";
  return `${body || "Imported from ClickUp."}${commentBlock}\n\n## Upstream\n\n${upstream}`;
}

function automationFetch(options: ClickUpSyncDeps): typeof fetch {
  return (input, init) => requestClickUp(options.fetchImpl, String(input), init ?? {}, options.retry);
}

async function readAutomation<T>(read: () => Promise<T>, stats: SyncStats): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (!isTransientNetworkError(error)) throw error;
    stats.commentFetchFailures += 1;
    console.warn("ClickUp request verification failed transiently. Deferring to the next sync.", error);
    return;
  }
}

async function importNewTriggeredComments(
  root: string, synced: ClickUpSyncedTask, task: HarnessTask, upstream: UpstreamIssue,
  sources: AutomationSource[], options: ClickUpSyncDeps, stats: SyncStats
): Promise<number> {
  const { clickUpTaskId } = synced;
  const boundary = synced.importCommentsAfter ?? synced.lastProcessedCommentAt ?? "0";
  const requests = new Map<string, { id: string; date: string; text: string }>();
  for (const source of sources) {
    const found = await readAutomation(() =>
      clickupRequests(upstream, source, options.token, automationFetch(options), options.integrationUserId), stats);
    for (const comment of found ?? []) {
      if (Number(comment.date) > Math.max(source.since, Number(boundary))) requests.set(comment.id, comment);
    }
  }
  const triggers = [...requests.values()].sort((a, b) => Number(a.date) - Number(b.date) || a.id.localeCompare(b.id));
  const known = new Set(task.messages?.map(message => message.id));
  const messages = triggers.filter(comment => comment.id !== task.upstream?.triggerCommentId).map(comment => ({
    id: createHash("sha256").update(JSON.stringify([options.connectionId, synced.clickUpTaskId, comment.id])).digest("hex"),
    author: "operator" as const,
    body: `ClickUp comment ${comment.id}:\n\n${comment.text}`.trim(),
    createdAt: new Date().toISOString()
  })).filter(message => !known.has(message.id));
  if (!triggers.length) return 0;
  await options.assertCurrent();
  const account = await getConnection(root, options.connectionId);
  const currentSources = account ? await automationSources(root, account) : [];
  if (!account || sources.some(source => !currentSources.some(row => row.revision === source.revision &&
      enrolledFor(row, account, row.source)))) throw new EnrollmentChanged();
  const added = messages.length ? await appendTaskMessages(root, task.id, messages) : 0;
  const latest = triggers.at(-1)!.date;
  if (Number(latest) > Number(synced.lastProcessedCommentAt ?? "0")) {
    await updateClickUpSyncState(root, state => {
      const current = state.tasks[clickUpTaskId];
      if (!current || current.harnessTaskId !== task.id || Number(current.lastProcessedCommentAt ?? "0") >= Number(latest)) return state;
      return { ...state, tasks: { ...state.tasks,
        [clickUpTaskId]: { ...current, importCommentsAfter: boundary, lastProcessedCommentAt: latest } } };
    }, options.connectionId);
  }
  return added;
}

// A claimed job must retain an uncertain outcome if ClickUp accepted the POST but lost the reply.
function deferTransientCommentPost(error: unknown, clickUpTaskId: string, kind: "pickup" | "completion"): void {
  if (commitAttempt() || !isTransientNetworkError(error)) throw error;
  console.warn(
    `harness:clickup-sync task ${clickUpTaskId} ${kind} comment post failed transiently ` +
      `(${describeNetworkError(error)}); deferring to next interval.`,
    error
  );
}

async function pushOutbound(
  root: string,
  options: ClickUpSyncDeps,
  clickUpTaskId: string,
  synced: ClickUpSyncedTask
): Promise<number> {
  const { token, fetchImpl, connectionId } = options;
  const task = await getTask(root, synced.harnessTaskId);
  if (!task) return 0;
  if (task.resolution === "cancelled" || task.upstream?.closedAt) return 0;

  const current = normalizeSyncedTask(synced);
  const pmStatus = await outboundPmStatus(root, task);
  async function persist(patch: Partial<ClickUpSyncedTask>) {
    await updateClickUpSyncState(root, (state) => {
      const existing = state.tasks[clickUpTaskId];
      if (!existing) return state;
      const { lastOutboundFingerprint: _legacy, ...rest } = existing;
      const merged: ClickUpSyncedTask = { ...rest, ...patch };
      if (patch.lastPostedStatus !== undefined) {
        delete merged.lastRejectedStatus;
      }
      if (synced.lastOutboundFingerprint && merged.pickedUpCommentPosted === undefined) {
        merged.pickedUpCommentPosted = true;
      }
      return { ...state, tasks: { ...state.tasks, [clickUpTaskId]: merged } };
    }, connectionId);
  }

  const statusPatch: Partial<ClickUpSyncedTask> = {};
  let wrote = false;

  const clickUpStatus = statusToClickUp(pmStatus);
  if (
    clickUpStatus &&
    clickUpStatus !== current.lastPostedStatus &&
    clickUpStatus !== current.lastRejectedStatus
  ) {
    await checkCommit();
    try {
      await updateClickUpTaskStatus({
        token,
        taskId: clickUpTaskId,
        status: clickUpStatus,
        fetchImpl
      });
      statusPatch.lastPostedStatus = clickUpStatus;
      wrote = true;
    } catch (error) {
      if (!(error instanceof ClickUpApiError) || error.status !== 400) throw error;
      statusPatch.lastRejectedStatus = clickUpStatus;
    }
  }

  if (Object.keys(statusPatch).length || synced.lastOutboundFingerprint) await persist(statusPatch);

  async function post(kind: "pickup" | "completion", text: string) {
    const attempt = commitAttempt();
    if (attempt) {
      await updateClickUpSyncState(root, state => {
        if (state.pendingComment || state.tasks[clickUpTaskId]?.harnessTaskId !== synced.harnessTaskId) {
          throw Error("ClickUp comment needs review before posting.");
        }
        return { ...state, pendingComment: { attempt, clickUpTaskId, harnessTaskId: synced.harnessTaskId, kind } };
      }, connectionId);
    }
    await checkCommit();
    try {
      await createClickUpComment({ token, taskId: clickUpTaskId, text, fetchImpl });
    } catch (error) {
      if (attempt && (error instanceof EnrollmentChanged || error instanceof ClickUpRateLimitError || isRejection(error))) {
        await reconcileComment(root, attempt, "retry");
      }
      return deferTransientCommentPost(error, clickUpTaskId, kind);
    }
    if (attempt) await reconcileComment(root, attempt, "committed");
    else await persist(kind === "pickup" ? { pickedUpCommentPosted: true } : { completedCommentPosted: true });
    wrote = true;
  }

  if (!current.pickedUpCommentPosted && task.startedAt) {
    await post("pickup", "Mission Control picked up this ticket.");
  }
  if (!current.completedCommentPosted && task.resolution === "completed") {
    await post("completion", completionComment(task));
  }

  return wrote ? 1 : 0;
}

/**
 * Drops the legacy fingerprint marker, seeding the pickup flag from it exactly once so tickets
 * already announced before this change are not re-announced with the new wording.
 */
function normalizeSyncedTask(synced: ClickUpSyncedTask): ClickUpSyncedTask {
  const { lastOutboundFingerprint, ...rest } = synced;
  return { ...rest, pickedUpCommentPosted: rest.pickedUpCommentPosted ?? Boolean(lastOutboundFingerprint) };
}

function completionComment(task: HarnessTask): string {
  const base = "Mission Control completed this ticket.";
  const mergeRequest = task.mergeRequest;
  if (!mergeRequest?.url) return base;
  const label = mergeRequest.provider === "github" ? "PR" : "MR";
  return `${base}\n${label}: ${mergeRequest.url}`;
}

async function outboundPmStatus(root: string, task: HarnessTask): Promise<PmStatus> {
  const workflow = await loadWorkflow(root, task.workflowRun?.workflowId ?? "code-feature");
  return effectivePmStatus(task, workflow);
}

function statusToClickUp(status: PmStatus): string | undefined {
  if (status === "in_progress") return "in progress";
  if (status === "in_review") return "in review";
  return undefined;
}

function completed(summary: string, stats: SyncStats): AutonomyRunResult {
  const deferred =
    stats.commentFetchFailures > 0
      ? ` ${stats.commentFetchFailures} task comment fetch(es) failed transiently; deferred to next interval.`
      : "";
  return { jobId: "clickup-ticket-sync", status: "completed", summary: `${summary}${deferred}`, proposalsCreated: 0 };
}

function blocked(summary: string): AutonomyRunResult {
  return { jobId: "clickup-ticket-sync", status: "blocked", summary, proposalsCreated: 0 };
}
