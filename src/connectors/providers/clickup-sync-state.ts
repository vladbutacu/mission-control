import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { readJsonFile, updateJsonFile } from "../../core/infra/fs.ts";
import { getProject } from "../../core/projects/registry.ts";
import type { HarnessTarget } from "../../core/types.ts";
import { listConnections, originalConnectionId, resolveConnection } from "../store.ts";

export interface ClickUpSyncedTask {
  clickUpTaskId: string;
  harnessTaskId: string;
  listId: string;
  taskUrl?: string;
  lastSeenUpdatedAt?: string;
  lastProcessedCommentAt?: string;
  /** Fixed boundary for comments processed before message IDs or before reopening. */
  importCommentsAfter?: string;
  /** @deprecated Legacy dedup marker; read once during migration to seed pickedUpCommentPosted, never written. */
  lastOutboundFingerprint?: string;
  pickedUpCommentPosted?: boolean;
  completedCommentPosted?: boolean;
  lastPostedStatus?: string;
  lastRejectedStatus?: string;
  triggerSource: "description" | "comment";
}

export interface ClickUpSyncState {
  reviewedComments?: Record<string, ReviewedClickUpComment>;
  pendingComment?: {
    attempt: string;
    clickUpTaskId: string;
    harnessTaskId: string;
    kind: "pickup" | "completion";
  };
  listCursors: Record<string, string>;
  tasks: Record<string, ClickUpSyncedTask>;
}

export interface ReviewedClickUpComment {
  attempt: string;
  connectionId: string;
  clickUpTaskId: string;
  harnessTaskId: string;
  listId: string;
  text: string;
  state: "prepared" | "pending" | "verified" | "rejected";
  createdAt: string;
  providerUserId?: string;
  workspace?: string;
  providerUpdatedAt?: string;
  providerTitle?: string;
  teamId?: string;
  listName?: string;
  priorCommentIds?: string[];
  submissionStartedAt?: string;
  sourceDigest?: string;
  commentId?: string;
  url?: string;
}

/** Atomically reserve a reviewed comment before its non-idempotent provider POST. */
export async function beginReviewedClickUpComment(root: string, entry: ReviewedClickUpComment) {
  let reserved = false;
  await updateClickUpSyncState(root, current => {
    const linked = current.tasks[entry.clickUpTaskId];
    const prior = Object.values(current.reviewedComments ?? {});
    const prepared = current.reviewedComments?.[entry.attempt];
    if (linked && (linked.harnessTaskId !== entry.harnessTaskId || linked.listId !== entry.listId) ||
        !prepared || prepared.state !== "prepared" || prepared.text !== entry.text ||
        prepared.connectionId !== entry.connectionId || prepared.clickUpTaskId !== entry.clickUpTaskId ||
        prepared.harnessTaskId !== entry.harnessTaskId || prepared.listId !== entry.listId ||
        prior.some(row => row.clickUpTaskId === entry.clickUpTaskId && row.state === "pending")) return current;
    reserved = true;
    return { ...current, reviewedComments: { ...current.reviewedComments, [entry.attempt]: entry } };
  }, entry.connectionId);
  return reserved;
}

export async function prepareReviewedClickUpComment(root: string, entry: ReviewedClickUpComment) {
  let prepared = false;
  await updateClickUpSyncState(root, current => {
    const linked = current.tasks[entry.clickUpTaskId];
    if (linked && (linked.harnessTaskId !== entry.harnessTaskId || linked.listId !== entry.listId) ||
        Object.values(current.reviewedComments ?? {}).some(row => row.clickUpTaskId === entry.clickUpTaskId &&
          row.state === "pending")) return current;
    prepared = true;
    const reviewedComments = Object.fromEntries(Object.entries(current.reviewedComments ?? {}).filter(([, row]) =>
      !(row.clickUpTaskId === entry.clickUpTaskId && row.state === "prepared")));
    return { ...current, reviewedComments: { ...reviewedComments, [entry.attempt]: entry } };
  }, entry.connectionId);
  return prepared;
}

export async function cancelPreparedClickUpComment(root: string, connectionId: string, attempt: string) {
  let cancelled = false;
  await updateClickUpSyncState(root, current => {
    const entry = current.reviewedComments?.[attempt];
    if (!entry || entry.connectionId !== connectionId || entry.state !== "prepared") return current;
    cancelled = true;
    const reviewedComments = { ...current.reviewedComments };
    delete reviewedComments[attempt];
    return { ...current, reviewedComments };
  }, connectionId);
  return cancelled;
}

export async function editPreparedClickUpComment(root: string, connectionId: string, attempt: string, text: string) {
  let edited = false;
  await updateClickUpSyncState(root, current => {
    const entry = current.reviewedComments?.[attempt];
    if (!entry || entry.connectionId !== connectionId || entry.state !== "prepared") return current;
    edited = true;
    return { ...current, reviewedComments: { ...current.reviewedComments, [attempt]: { ...entry, text } } };
  }, connectionId);
  return edited;
}

export async function verifyReviewedClickUpComment(root: string, connectionId: string, attempt: string,
  commentId: string, url: string) {
  let verified = false;
  await updateClickUpSyncState(root, current => {
    const entry = current.reviewedComments?.[attempt];
    if (!entry || entry.connectionId !== connectionId || entry.state !== "pending" ||
        (entry.commentId && entry.commentId !== commentId)) return current;
    verified = true;
    return { ...current, reviewedComments: { ...current.reviewedComments, [attempt]: { ...entry,
      state: "verified", commentId, url } } };
  }, connectionId);
  return verified;
}

export async function recordReviewedClickUpCommentId(root: string, connectionId: string, attempt: string,
  commentId: string, url: string) {
  let recorded = false;
  await updateClickUpSyncState(root, current => {
    const entry = current.reviewedComments?.[attempt];
    if (!entry || entry.connectionId !== connectionId || entry.state !== "pending") return current;
    recorded = true;
    return { ...current, reviewedComments: { ...current.reviewedComments, [attempt]: { ...entry, commentId, url } } };
  }, connectionId);
  return recorded;
}

export async function rejectReviewedClickUpComment(root: string, connectionId: string, attempt: string) {
  let rejected = false;
  await updateClickUpSyncState(root, current => {
    const entry = current.reviewedComments?.[attempt];
    if (!entry || entry.connectionId !== connectionId || entry.state !== "pending") return current;
    rejected = true;
    return { ...current, reviewedComments: { ...current.reviewedComments, [attempt]: { ...entry, state: "rejected" } } };
  }, connectionId);
  return rejected;
}

function statePath(root: string): string {
  return path.join(root, "data", "state", "clickup-sync.json");
}

interface Partition {
  connectionId?: string;
  state: ClickUpSyncState;
}

type RecoveryReceipt = { token: string; decision: "committed" | "retry" };
type SyncFile = ClickUpSyncState | { version: 2; partitions: Partition[]; recoveryReceipts?: Record<string, RecoveryReceipt> };

function emptyState(): ClickUpSyncState {
  return { listCursors: {}, tasks: {} };
}

function partitions(file: SyncFile, original: string | null): Partition[] {
  if ("version" in file) {
    if (file.version !== 2) throw Error("Unsupported ClickUp sync state.");
    return file.partitions;
  }
  return [{ ...(original ? { connectionId: original } : {}), state: file }];
}

async function readPartitions(root: string) {
  const file = await readJsonFile<SyncFile>(root, statePath(root), { version: 2, partitions: [] });
  return partitions(file, "version" in file ? null : await originalConnectionId(root, "clickup"));
}

export async function clickUpRecoveryReceipt(root: string, attempt: string) {
  const file = await readJsonFile<SyncFile>(root, statePath(root), { version: 2, partitions: [] });
  return "version" in file ? file.recoveryReceipts?.[attempt] : undefined;
}

// Recovery must include disconnected accounts. A missing credential is not proof of a failed POST.
export async function pendingClickUpComment(root: string, restore?: () => Promise<string>) {
  const file = statePath(root);
  const bytes = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (bytes === undefined) return;
  const data = JSON.parse(bytes) as SyncFile;
  const matches = partitions(data, null).filter(row => row.state.pendingComment);
  if (matches.length > 1) throw Error("Ambiguous pending ClickUp comment.");
  const row = matches[0];
  const pending = row?.state.pendingComment;
  if (!pending) return;
  if (restore) {
    // Only the unpublished restore staging directory may be rewritten without a writer lock.
    pending.attempt = await restore();
    await writeFile(file, JSON.stringify(data, null, 2) + "\n");
  }
  return { connectionId: row?.connectionId, ...pending };
}

export async function listClickUpSyncStates(root: string): Promise<Partition[]> {
  const rows = await readPartitions(root);
  const owners = (await listConnections(root)).filter(c => c.providerId === "clickup" && c.status === "connected");
  return rows.filter(row => row.connectionId === undefined
    ? owners.length === 0
    : owners.some(c => c.id === row.connectionId));
}

export async function pendingReviewedClickUpComment(root: string, harnessTaskId: string) {
  const rows = await readPartitions(root);
  const entries = rows.flatMap(row => Object.values(row.state.reviewedComments ?? {}).filter(entry => entry.harnessTaskId === harnessTaskId));
  const pending = entries.filter(entry => entry.state === "pending");
  if (pending.length > 1) throw Error("Ambiguous pending ClickUp comments.");
  const entry = pending[0] ?? entries.filter(item => item.state === "verified").sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return entry ? { attempt: entry.attempt, connectionId: entry.connectionId, state: entry.state, ...(entry.url && { url: entry.url }) } : undefined;
}

export async function getClickUpSyncState(root: string, connectionId?: string): Promise<ClickUpSyncState> {
  const owner = await resolveConnection(root, "clickup", connectionId);
  if (!owner) return emptyState();
  return (await readPartitions(root)).find(row => row.connectionId === owner.id)?.state ?? emptyState();
}

export async function updateClickUpSyncState(
  root: string,
  updater: (state: ClickUpSyncState) => ClickUpSyncState,
  connectionId?: string
): Promise<ClickUpSyncState> {
  const owner = await resolveConnection(root, "clickup", connectionId);
  if (!owner && (connectionId !== undefined || (await listConnections(root)).some(c => c.providerId === "clickup"))) {
    throw Error("ClickUp enrollment unavailable.");
  }
  const original = await originalConnectionId(root, "clickup");
  let updated: ClickUpSyncState;
  await updateJsonFile<SyncFile>(root, statePath(root), { version: 2, partitions: [] }, file => {
    const rows = partitions(file, original);
    const row = rows.find(entry => entry.connectionId === owner?.id);
    updated = updater(row?.state ?? emptyState());
    if (row) row.state = updated;
    else rows.push({ ...(owner ? { connectionId: owner.id } : {}), state: updated });
    return { ...("version" in file ? file : {}), version: 2, partitions: rows };
  });
  return updated!;
}

type PendingComment = NonNullable<ClickUpSyncState["pendingComment"]> & { connectionId?: string | undefined };

export async function reconcileComment(root: string, attempt: string, decision: "committed" | "retry",
  guard?: { expected: PendingComment | undefined; token?: string }) {
  const original = await originalConnectionId(root, "clickup");
  await updateJsonFile<SyncFile>(root, statePath(root), { version: 2, partitions: [] }, file => {
    if (guard) {
      const pending = partitions(file, null).flatMap(row => row.state.pendingComment
        ? [{ ...row.state.pendingComment, ...(row.connectionId ? { connectionId: row.connectionId } : {}) }] : []);
      const expected = guard.expected;
      if (pending.length !== (expected ? 1 : 0) || expected && (
        pending[0]?.attempt !== expected.attempt || pending[0]?.clickUpTaskId !== expected.clickUpTaskId ||
        pending[0]?.harnessTaskId !== expected.harnessTaskId || pending[0]?.kind !== expected.kind ||
        pending[0]?.connectionId !== expected.connectionId)) throw Error("Pending ClickUp comment changed.");
    }
    const rows = partitions(file, original);
    const matches = rows.filter(row => row.state.pendingComment?.attempt === attempt);
    if (matches.length > 1) throw Error("Ambiguous pending ClickUp comment.");
    const row = matches[0];
    if (!row?.state.pendingComment) return file;
    const { clickUpTaskId, harnessTaskId, kind } = row.state.pendingComment;
    const current = row.state.tasks[clickUpTaskId];
    // The receipt belongs to the reviewed attempt. A replacement ticket must keep its own posting flags.
    delete row.state.pendingComment;
    if (decision === "committed" && current?.harnessTaskId === harnessTaskId) {
      current[kind === "pickup" ? "pickedUpCommentPosted" : "completedCommentPosted"] = true;
    }
    return { ...("version" in file ? file : {}), version: 2, partitions: rows,
      ...(guard?.token ? { recoveryReceipts: {
        ...("version" in file ? file.recoveryReceipts : {}), [attempt]: { token: guard.token, decision }
      } } : {}) };
  });
}

export async function listSubscribedClickUpListIds(root: string, connectionId?: string): Promise<string[]> {
  const connection = await resolveConnection(root, "clickup", connectionId);
  const clickup = connection?.config.clickup;
  const ids = [...(clickup?.subscribedListIds ?? []), ...(clickup?.listId ? [clickup.listId] : [])];
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

export async function projectAssignmentForList(root: string, listId: string, connectionId?: string): Promise<{
  projectId?: string;
  repoPath?: string;
  targets?: HarnessTarget[];
}> {
  const connection = await resolveConnection(root, "clickup", connectionId);
  const projectId = connection?.config.clickup?.listProjectBindings?.[listId]?.trim();
  if (!projectId) return {};
  const project = await getProject(root, projectId);
  if (!project || project.status !== "active") return {};
  return {
    projectId: project.id,
    repoPath: project.repoPath,
    targets: [{ raw: `@${project.repoPath}`, path: project.repoPath, kind: "directory" }]
  };
}
