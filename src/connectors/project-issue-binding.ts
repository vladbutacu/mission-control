import { listProjects, resolveGitTopLevel, type ProjectRecord } from "../core/projects/registry.ts";
import { parseGitIssueUrl, parseRemoteRepoRef, readOriginRemote } from "./repo-bind.ts";

export async function resolveIssueProject(
  root: string, provider: "github" | "gitlab", issueUrl: string
): Promise<ProjectRecord | undefined> {
  const ref = parseGitIssueUrl(provider, issueUrl);
  if (!ref) return;
  const key = `https://${ref.host}/${ref.slug}`.toLowerCase();
  const projects = await listProjects(root);
  let matches = projects.filter(project => project.repositoryUrl?.toLowerCase() === key);
  if (!matches.length) {
    matches = [];
    for (const project of projects) {
      if (project.repositoryUrl) continue;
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
