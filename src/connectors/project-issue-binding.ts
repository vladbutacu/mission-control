import { readConnectionSnapshot } from "./store.ts";
import { sourceKey } from "./source-placement.ts";
import { listProjects, resolveGitTopLevel, type ProjectRecord } from "../core/projects/registry.ts";
import { parseGitIssueUrl, parseRemoteRepoRef, readOriginRemote } from "./repo-bind.ts";

export async function resolveIssueProject(
  root: string, provider: "github" | "gitlab", issueUrl: string, connectionId?: string, nativeProject?: string
): Promise<ProjectRecord | undefined> {
  const ref = parseGitIssueUrl(provider, issueUrl);
  if (!ref) return;
  const key = `https://${ref.host}/${ref.slug}`.toLowerCase();
  const projects = await listProjects(root);
  const state = connectionId ? await readConnectionSnapshot(root) : undefined;
  const connection = state?.connections.find(c => c.id === connectionId && c.status === "connected" && c.providerId === provider);
  if (connectionId && !connection) throw Error("Source account unavailable.");
  const binding = connection && state?.sourceDecisions.bindings?.[sourceKey(connection, key, nativeProject)];
  let matches = binding ? projects.filter(p => p.id === binding.projectId) : projects.filter(project => project.repositoryUrl?.toLowerCase() === key);
  if (binding && (!matches.length || binding.repository !== key ||
    (matches[0]?.repositoryUrl && matches[0].repositoryUrl.toLowerCase() !== key))) {
    throw Error("Source assignment changed. Check the destination in Unassigned.");
  }
  if (binding && matches[0] && !matches[0].repositoryUrl) {
    const origin = await readOriginRemote(matches[0].repoPath);
    const remote = origin && parseRemoteRepoRef(origin);
    if (origin && (!remote || `https://${remote.host}/${remote.slug}`.toLowerCase() !== key)) {
      throw Error("Checkout origin changed. Review the project before starting.");
    }
  }
  if (!matches.length) {
    matches = [];
    for (const project of projects) {
      if (project.repositoryUrl || project.requireSourceBinding) continue;
      const origin = await readOriginRemote(project.repoPath);
      const remote = origin ? parseRemoteRepoRef(origin) : null;
      if (remote && `https://${remote.host}/${remote.slug}`.toLowerCase() === key) {
        matches.push(project);
        if (matches.length > 1) break;
      }
    }
  }
  if (matches.length > 1) {
    throw new Error("Multiple local projects match this repository. Set the repository URL on the project you want to use.");
  }
  const project = matches[0];
  if (!project) return;
  if (project.status === "paused") {
    throw new Error(`Project "${project.name}" is paused. Set it to Active before starting work.`);
  }
  if (resolveGitTopLevel(project.repoPath) !== project.repoPath) {
    throw new Error(`The checkout for "${project.name}" is unavailable. Update its local path before starting work.`);
  }
  return project;
}
