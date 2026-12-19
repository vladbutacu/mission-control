import { issueReader, listResourcePages, type ResourcePageOptions } from "./resource-pages.ts";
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
}

function listGitlabProjects(token: string, fetchImpl: FetchLike, options: ResourcePageOptions) {
  return listResourcePages<GitlabProject>(
    options,
    (page, signal) => fetchImpl(`https://gitlab.com/api/v4/projects?membership=true&per_page=100&page=${page}`, {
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
  onIssueLimit?: () => void;
  token?: string;
  projectsRoot: string;
  fetchImpl?: FetchLike;
  perProjectLimit?: number;
  projectId?: string;
  totalLimit?: number;
}): Promise<CreateTaskInput[]> {
  if (!options.token) {
    return [];
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const perProjectLimit = options.perProjectLimit ?? 10;
  const totalLimit = options.totalLimit ?? 50;
  const [projects, repoIndex] = await Promise.all([
    listGitlabProjects(options.token, fetchImpl, options),
    indexLocalRepos(options.projectsRoot)
  ]);

  const readIssues = issueReader(options);
  const tasks: CreateTaskInput[] = [];
  for (const project of projects) {
    if (options.projectId && options.projectId !== String(project.id)) continue;
    const issues = await readIssues<GitlabIssue>(
      Math.min(perProjectLimit, totalLimit - tasks.length),
      (_, signal) => fetchImpl(
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(String(project.id))}/issues?state=opened&per_page=${perProjectLimit}`,
        { signal, headers: { Authorization: `Bearer ${options.token}` } }
      ),
      issue => ({ id: issue.iid, url: issue.web_url, skip: false }),
      perProjectLimit
    );
    for (const issue of issues) {
      const bound = bindIssueTask({
        title: `GitLab ${project.path_with_namespace} #${issue.iid}: ${issue.title}`,
        issueUrl: issue.web_url,
        source: "gitlab",
        host: "gitlab.com",
        slug: project.path_with_namespace,
        projectsRoot: options.projectsRoot,
        repoIndex
      });
      tasks.push({
        title: `GitLab ${project.path_with_namespace} #${issue.iid}: ${issue.title}`,
        description: bound.description,
        agent: "claude",
        source: "gitlab",
        upstream: { provider: "gitlab", project: String(project.id), id: String(issue.iid), url: issue.web_url },
        links: [{ label: `#${issue.iid}`, url: issue.web_url }],
        targets: bound.targets
      });
    }
  }
  return tasks;
}