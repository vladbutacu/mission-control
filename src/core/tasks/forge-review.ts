import crypto from "node:crypto";
import type { ConnectorVault } from "../../connectors/vault/types.ts";
import { forgeReviewIsInactive } from "../merge-request/review-lifecycle.ts";
import { classifyForgeReview, getMergeRequestReviewSnapshot } from "../merge-request/reviews.ts";
import type { ForgeReviewRecord, MergeRequestReviewSnapshot } from "../merge-request/types.ts";
import { taskMessagesScope, taskScopes } from "../infra/state-bus.ts";
import type { HarnessTask } from "../types.ts";
import { applyOverrideClearing } from "./status.ts";
import { getTask, listTasks, updateTask } from "./store.ts";
import type { SteeringCommand } from "./steering-types.ts";
import { findRepoRemediationStepId, loadWorkflow } from "../workflows/index.ts";
import { routeWorkflowToImplementation } from "../workflows/run.ts";

type FetchLike = typeof fetch;

export interface ForgeReviewRefreshOptions {
  fetchImpl?: FetchLike;
  vault?: ConnectorVault;
  now?: () => string;
  force?: boolean;
  maxAgeMs?: number;
}

export interface ForgeReviewRefreshSummary {
  scanned: number;
  ready: number;
  changesRequested: number;
  staleOrUnverified: number;
  skipped: number;
  failed: number;
}

function reviewForRecord(record: ForgeReviewRecord | undefined, reviewId: string): boolean {
  return Boolean(record?.processedReviewIds?.includes(reviewId) || record?.lastProcessedReviewId === reviewId);
}

function hasManualHold(task: HarnessTask): boolean {
  const phase = task.activeSteeringAttempt?.phase;
  return Boolean(
    task.pausedAt || task.interruptedAt || task.statusOverride || task.blockedReason ||
    task.resolution === "cancelled" || task.workflowRun?.planDecision?.status === "pending" ||
    phase === "open" || phase === "settling" || phase === "followup"
  );
}

function preserveProcessedReviews(
  next: ForgeReviewRecord,
  current: ForgeReviewRecord | undefined
): ForgeReviewRecord {
  return {
    ...next,
    ...(current?.lastProcessedReviewId ? { lastProcessedReviewId: current.lastProcessedReviewId } : {}),
    ...(current?.processedReviewIds?.length ? { processedReviewIds: current.processedReviewIds } : {})
  };
}

async function recordForgeReviewFailure(root: string, task: HarnessTask, error: unknown): Promise<void> {
  const mergeRequest = task.mergeRequest;
  if (!mergeRequest) return;
  const checkedAt = new Date().toISOString();
  const detail = error instanceof Error ? error.message : String(error);
  await updateTask(root, task.id, (current) => {
    if (forgeReviewIsInactive(current) || current.forgeReview?.checkedAt !== task.forgeReview?.checkedAt) return current;
    if (current.mergeRequest?.provider !== mergeRequest.provider || current.mergeRequest.number !== mergeRequest.number) return current;
    return {
      ...current,
      forgeReview: {
        provider: mergeRequest.provider,
        number: mergeRequest.number,
        url: mergeRequest.url,
        status: "unknown",
        headRevision: current.validatedAuthorRevision?.revision ?? current.forgeReview?.headRevision ?? null,
        draft: current.forgeReview?.draft ?? null,
        checkedAt,
        lastError: detail,
        ...(current.forgeReview?.lastProcessedReviewId ? { lastProcessedReviewId: current.forgeReview.lastProcessedReviewId } : {}),
        ...(current.forgeReview?.processedReviewIds ? { processedReviewIds: current.forgeReview.processedReviewIds } : {}),
        ...(current.forgeReview?.changesRequested ? { changesRequested: current.forgeReview.changesRequested } : {})
      },
      updatedAt: checkedAt
    };
  });
}

export function observeForgeReview(task: HarnessTask, snapshot: MergeRequestReviewSnapshot | null, checkedAt: string): ForgeReviewRecord {
  const request = task.mergeRequest!;
  const prior = task.forgeReview?.url === request.url ? task.forgeReview : undefined;
  if (!snapshot && prior) return { ...prior, lastError: "Could not verify review status.", observedOnly: true };
  if (!snapshot) return {
    provider: request.provider, number: request.number, url: request.url, status: "unknown",
    headRevision: null, draft: null, checkedAt, observedOnly: true
  };
  return { ...preserveProcessedReviews(classifyForgeReview(task, snapshot), prior), observedOnly: true };
}

/** Persist a forge snapshot and atomically queue exact, current-revision feedback once. */
export async function recordForgeReviewSnapshot(
  root: string,
  taskId: string,
  snapshot: MergeRequestReviewSnapshot,
  options: { startedAt?: string } = {}
): Promise<HarnessTask> {
  const initial = await getTask(root, taskId);
  if (!initial?.workflowRun) throw new Error("Task " + taskId + " has no workflow run.");
  const workflow = await loadWorkflow(root, initial.workflowRun.workflowId);
  const remediationStepId = findRepoRemediationStepId(workflow);

  const updated = await updateTask(root, taskId, (current) => {
    const mergeRequest = current.mergeRequest;
    if (!mergeRequest || forgeReviewIsInactive(current) || mergeRequest.provider !== snapshot.provider || mergeRequest.number !== snapshot.number || mergeRequest.url !== snapshot.url) return current;
    if (options.startedAt && current.forgeReview && current.forgeReview.checkedAt > options.startedAt) return current;
    const classified = preserveProcessedReviews(classifyForgeReview(current, snapshot), current.forgeReview);
    const request = classified.changesRequested;
    const requestId = request?.reviewId;
    const exactCurrentRequest = Boolean(
      snapshot.state === "open" && !snapshot.draft && classified.status === "changes_requested" && requestId && request?.revisionAttested &&
      request.revision === snapshot.headRevision && current.validatedAuthorRevision?.revision === snapshot.headRevision
    );
    const canRoute = Boolean(
      exactCurrentRequest && remediationStepId && current.workflowRun &&
      current.workflowRun.workflowId === workflow.id && !hasManualHold(current) &&
      !reviewForRecord(current.forgeReview, requestId!)
    );
    if (!canRoute) return { ...current, forgeReview: classified, updatedAt: snapshot.checkedAt };

    const processedReviewIds = [...new Set([...(current.forgeReview?.processedReviewIds ?? []), requestId!])].slice(-1000);
    const timestamp = snapshot.checkedAt;
    const forgeReview: ForgeReviewRecord = {
      ...classified,
      lastProcessedReviewId: requestId!,
      processedReviewIds
    };
    const { completedAt: _completed, blockedReason: _blocked, commitCount: _commits, pushedAt: _pushed, resolution: _resolution, ...rest } = current;
    const body = request?.body?.trim();
    const message = {
      id: crypto.randomUUID(),
      author: "system" as const,
      body: "Forge review requested changes for " + snapshot.headRevision + (body ? "\n\n" + body : ""),
      createdAt: timestamp,
      stepId: current.workflowRun!.currentStepId
    };
    const workflowRun = routeWorkflowToImplementation(workflow, current.workflowRun!, "changes_requested");
    const correction: SteeringCommand | undefined = body && current.validatedAuthorRevision ? {
      id: message.id,
      stepId: workflowRun.currentStepId,
      targetRunId: current.validatedAuthorRevision.runId,
      actor: "forge",
      text: body,
      createdAt: timestamp,
      status: "queued"
    } : undefined;
    return applyOverrideClearing({
      ...rest,
      workflowRun,
      forgeReview,
      messages: [...current.messages, message],
      ...(correction ? { steeringCommands: [...(current.steeringCommands ?? []), correction] } : {}),
      updatedAt: timestamp
    }, workflow);
  }, { scopes: [...taskScopes(taskId), taskMessagesScope(taskId)] });
  if (!updated) throw new Error("Task " + taskId + " no longer exists.");
  return updated;
}

export async function refreshTaskForgeReview(
  root: string,
  task: HarnessTask,
  options: ForgeReviewRefreshOptions = {}
): Promise<{ taskId: string; status: ForgeReviewRecord["status"] | "skipped"; routed: boolean }> {
  if (!task.mergeRequest || !task.repoPath || forgeReviewIsInactive(task)) {
    return { taskId: task.id, status: "skipped", routed: false };
  }
  const checkedAt = options.now?.() ?? new Date().toISOString();
  const maxAgeMs = options.maxAgeMs ?? 60_000;
  if (!options.force && !task.forgeReview?.observedOnly && task.forgeReview?.checkedAt && Date.parse(checkedAt) - Date.parse(task.forgeReview.checkedAt) < maxAgeMs) {
    return { taskId: task.id, status: "skipped", routed: false };
  }
  const snapshot = await getMergeRequestReviewSnapshot({
    root, task,
    repoPath: task.repoPath,
    url: task.mergeRequest.url,
    provider: task.mergeRequest.provider,
    number: task.mergeRequest.number,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.vault ? { vault: options.vault } : {})
  });
  const saved = await recordForgeReviewSnapshot(root, task.id, snapshot, { startedAt: checkedAt });
  const previous = task.forgeReview?.lastProcessedReviewId;
  return {
    taskId: task.id,
    status: saved.forgeReview?.status ?? "unknown",
    routed: Boolean(saved.forgeReview?.lastProcessedReviewId && saved.forgeReview.lastProcessedReviewId !== previous)
  };
}

export async function refreshForgeReviews(
  root: string,
  tasks?: HarnessTask[],
  options: ForgeReviewRefreshOptions = {}
): Promise<ForgeReviewRefreshSummary> {
  const list = tasks ?? await listTasks(root);
  const summary: ForgeReviewRefreshSummary = {
    scanned: 0, ready: 0, changesRequested: 0, staleOrUnverified: 0, skipped: 0, failed: 0
  };
  for (const task of list) {
    if (!task.mergeRequest || !task.repoPath) continue;
    summary.scanned += 1;
    try {
      const result = await refreshTaskForgeReview(root, task, options);
      if (result.status === "skipped") summary.skipped += 1;
      else if (result.status === "ready") summary.ready += 1;
      else if (result.status === "changes_requested") summary.changesRequested += 1;
      else if (result.status === "changes_requested_stale" || result.status === "changes_requested_unverified") summary.staleOrUnverified += 1;
    } catch (error) {
      summary.failed += 1;
      await recordForgeReviewFailure(root, task, error);
    }
  }
  return summary;
}
