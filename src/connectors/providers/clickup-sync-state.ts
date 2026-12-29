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
  pendingComment?: {
    attempt: string;
    clickUpTaskId: string;
    harnessTaskId: string;
    kind: "pickup" | "completion";
  };
  listCursors: Record<string, string>;
  tasks: Record<string, ClickUpSyncedTask>;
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
