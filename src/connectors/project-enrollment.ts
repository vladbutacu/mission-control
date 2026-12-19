import { getProject } from "../core/projects/registry.ts";
import type { HarnessTask } from "../core/types.ts";
import { parseRemoteRepoRef, readOriginRemote, type RemoteRepoRef } from "./repo-bind.ts";
import { listConnections, resolveConnection, resolveIssueConnection } from "./store.ts";

export type ForgeTask = Pick<HarnessTask, "projectId" | "upstream">;

async function matchesProject(root: string, projectId: string, repo: RemoteRepoRef) {
  const project = await getProject(root, projectId);
  if (project?.status !== "active") return false;
  const url = project.repositoryUrl ?? await readOriginRemote(project.repoPath);
  const remote = url && parseRemoteRepoRef(url);
  return !!remote && remote.host === repo.host && remote.slug.toLowerCase() === repo.slug.toLowerCase();
}

export async function resolveProjectEnrollment(
  root: string, provider: "github" | "gitlab", repo: RemoteRepoRef, task?: ForgeTask
) {
  const projectId = task?.projectId;
  const upstream = task?.upstream?.provider === provider ? task.upstream : undefined;
  const grants = projectId ? (await listConnections(root)).filter(row =>
    row.providerId === provider && row.status === "connected" && row.config.projectIds?.includes(projectId)
  ) : [];
  if (grants.length > 1) return null;
  const grant = grants[0];
  // An unbound legacy issue must prove its original owner independently of today's project grant.
  const owner = upstream
    ? await resolveIssueConnection(root, provider, upstream.connectionId)
    : await resolveConnection(root, provider, grant?.id);
  if (!owner || (grant && grant.id !== owner.id)) return null;
  if (owner.config.projectIds !== undefined || grant) {
    if (!projectId || !owner.config.projectIds?.includes(projectId) || !await matchesProject(root, projectId, repo)) return null;
  }
  return owner;
}
