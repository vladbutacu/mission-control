import path from "node:path";

import { readJsonFile, updateJsonFile } from "../../core/infra/fs.ts";
import { getProject } from "../../core/projects/registry.ts";
import type { HarnessTarget } from "../../core/types.ts";
import { listConnections } from "../store.ts";

export interface ClickUpSyncedTask {
  clickUpTaskId: string;
  harnessTaskId: string;
  listId: string;
  taskUrl?: string;
  lastSeenUpdatedAt?: string;
  lastProcessedCommentAt?: string;
  /** @deprecated Legacy dedup marker; read once during migration to seed pickedUpCommentPosted, never written. */
  lastOutboundFingerprint?: string;
  pickedUpCommentPosted?: boolean;
  completedCommentPosted?: boolean;
  lastPostedStatus?: string;
  lastRejectedStatus?: string;
  triggerSource: "description" | "comment";
}

export interface ClickUpSyncState {
  listCursors: Record<string, string>;
  tasks: Record<string, ClickUpSyncedTask>;
}

function statePath(root: string): string {
  return path.join(root, "data", "state", "clickup-sync.json");
}

export async function getClickUpSyncState(root: string): Promise<ClickUpSyncState> {
  return readJsonFile<ClickUpSyncState>(root, statePath(root), { listCursors: {}, tasks: {} });
}

export async function updateClickUpSyncState(
  root: string,
  updater: (state: ClickUpSyncState) => ClickUpSyncState
): Promise<ClickUpSyncState> {
  return updateJsonFile<ClickUpSyncState>(root, statePath(root), { listCursors: {}, tasks: {} }, updater);
}

export async function listSubscribedClickUpListIds(root: string): Promise<string[]> {
  const connection = (await listConnections(root)).find(
    (candidate) => candidate.providerId === "clickup" && candidate.status === "connected"
  );
  const clickup = connection?.config.clickup;
  const ids = [...(clickup?.subscribedListIds ?? []), ...(clickup?.listId ? [clickup.listId] : [])];
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

async function getClickUpListProjectBinding(root: string, listId: string): Promise<string | undefined> {
  const connection = (await listConnections(root)).find(
    (candidate) => candidate.providerId === "clickup" && candidate.status === "connected"
  );
  const projectId = connection?.config.clickup?.listProjectBindings?.[listId]?.trim();
  return projectId || undefined;
}

export async function projectAssignmentForList(root: string, listId: string): Promise<{
  projectId?: string;
  repoPath?: string;
  targets?: HarnessTarget[];
}> {
  const projectId = await getClickUpListProjectBinding(root, listId);
  if (!projectId) return {};
  const project = await getProject(root, projectId);
  if (!project || project.status !== "active") return {};
  return {
    projectId: project.id,
    repoPath: project.repoPath,
    targets: [{ raw: `@${project.repoPath}`, path: project.repoPath, kind: "directory" }]
  };
}
