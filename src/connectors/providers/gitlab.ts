import { listResourcePages, type ResourcePageOptions } from "./resource-pages.ts";
import { scanIssuePages } from "./issue-pages.ts";
import { bindIssueTask, indexLocalRepos } from "../repo-bind.ts";
import type { ConnectorResourceOption, CreateTaskInput } from "../../core/types.ts";

type FetchLike = typeof fetch;

interface GitlabUser {
  id?: unknown;
  username?: string;
  name?: string;
}

interface GitlabProject {
  id: number;
  path_with_namespace: string;
}

interface GitlabIssue {
  iid: number;
  state?: string;
  title: string;
  web_url: string;
  labels?: string[];
  updated_at?: string;
  description?: string;
  priority?: string | number | null;
}

function listGitlabProjects(token: string, fetchImpl: FetchLike, options: ResourcePageOptions) {
  return listResourcePages<GitlabProject>(
    options,
    (page, signal) => fetchImpl(`https://gitlab.com/api/v4/projects?membership=true&per_page=100&page=${page}&order_by=id&sort=asc`, {
      signal,
      headers: { Authorization: `Bearer ${token}` }
    }),
    repo => {
      if (!Number.isSafeInteger(repo.id) || repo.id < 1 ||
          typeof repo.path_with_namespace !== "string" || !repo.path_with_namespace) {
        throw new Error("Invalid GitLab project");
      }
      return [String(repo.id)];
    }
  );
}

export async function fetchGitlabAccount(
  token: string,
  fetchImpl: FetchLike = fetch
): Promise<{ id: unknown; accountLabel: string }> {
  const response = await fetchImpl("https://gitlab.com/api/v4/user", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!response.ok) {
    throw new Error(`GitLab account lookup failed with status ${response.status}`);
  }
  const user = (await response.json()) as GitlabUser;
  return { id: user.id, accountLabel: user.username ?? user.name ?? "GitLab user" };
}

export async function fetchGitlabResources(
  token: string,
  fetchImpl: FetchLike = fetch,
  options: ResourcePageOptions = {}
): Promise<ConnectorResourceOption[]> {
  const projects = await listGitlabProjects(token, fetchImpl, options);
  return projects.map((project) => ({
    id: String(project.id),
    label: project.path_with_namespace,
    meta: { projectId: String(project.id), slug: project.path_with_namespace }
  }));
}

export async function importGitlabIssues(options: ResourcePageOptions & {
  token?: string;
  projectsRoot: string;
  fetchImpl?: FetchLike;
  projectId?: string;
  selectedProject?: string;
}): Promise<CreateTaskInput[]> {
  if (!options.token) {
    return [];
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const repoIndex = await indexLocalRepos(options.projectsRoot);
  const pairs = await scanIssuePages<GitlabProject, GitlabIssue>(options, {
    resources: scan => {
      if (!options.selectedProject) return listGitlabProjects(options.token!, fetchImpl, scan);
      const id = options.selectedProject;
      if (!/^[1-9]\d*$/.test(id)) throw new Error("Invalid GitLab project ID");
      return listResourcePages<GitlabProject>(scan, async (_page, signal) => {
        const response = await fetchImpl(`https://gitlab.com/api/v4/projects/${id}`, {
          signal, redirect: "error", headers: { Authorization: `Bearer ${options.token}` }
        });
        if (!response.ok) return response;
        const project = await response.json() as GitlabProject;
        if (String(project.id) !== id || typeof project.path_with_namespace !== "string" || !project.path_with_namespace) {
          throw new Error("Invalid selected GitLab project");
        }
        return Response.json([project]);
      }, project => [String(project.id)]);
    },
    resourceKey: project => String(project.id),
    selected: project => (!options.selectedProject || options.selectedProject === String(project.id)) &&
      (!options.projectId || options.projectId === String(project.id)),
    request: (project, page, signal) => fetchImpl(
      `https://gitlab.com/api/v4/projects/${encodeURIComponent(String(project.id))}/issues?state=opened&per_page=100&page=${page}&order_by=created_at&sort=asc`,
      { signal, headers: { Authorization: `Bearer ${options.token}` } }
    ),
    issueKey: issue => {
      if (!Number.isSafeInteger(issue.iid) || issue.iid < 1 || typeof issue.title !== "string" ||
          typeof issue.web_url !== "string" || !issue.web_url) throw new Error("Invalid GitLab issue");
      return String(issue.iid);
    },
    include: issue => issue.state !== "closed"
  });
  const tasks: CreateTaskInput[] = [];
  for (const { resource: project, issue } of pairs) {
      const bound = bindIssueTask({
        title: `GitLab ${project.path_with_namespace} #${issue.iid}: ${issue.title}`,
        issueUrl: issue.web_url, source: "gitlab", host: "gitlab.com", slug: project.path_with_namespace,
        projectsRoot: options.projectsRoot, repoIndex
      });
      tasks.push({
        title: `GitLab ${project.path_with_namespace} #${issue.iid}: ${issue.title}`,
        description: bound.description, agent: "claude", source: "gitlab",
        upstream: { provider: "gitlab", project: String(project.id), id: String(issue.iid), url: issue.web_url,
          ...(Array.isArray(issue.labels) && { labels: issue.labels.filter(label => typeof label === "string") }),
          ...(issue.priority != null && { priority: String(issue.priority) }),
          ...(typeof issue.description === "string" && { description: issue.description }),
          ...(typeof issue.updated_at === "string" && { updatedAt: issue.updated_at }) },
        links: [{ label: `#${issue.iid}`, url: issue.web_url }], targets: bound.targets
      });
  }
  return tasks;
}