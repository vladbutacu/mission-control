import { issueReader, listResourcePages, type ResourcePageOptions } from "./resource-pages.ts";
import { bindIssueTask, indexLocalRepos } from "../repo-bind.ts";
import type { ConnectorResourceOption, CreateTaskInput } from "../../core/types.ts";

type FetchLike = typeof fetch;

interface GithubUser {
  id?: unknown;
  login?: string;
}

interface GithubRepo {
  id?: number;
  full_name: string;
  owner: { login: string };
  name: string;
}

interface GithubIssue {
  number: number;
  pull_request?: object;
  state?: string;
  title: string;
  html_url: string;
}

function listGithubRepos(token: string, fetchImpl: FetchLike, options: ResourcePageOptions) {
  return listResourcePages<GithubRepo>(
    options,
    (page, signal) => fetchImpl(`https://api.github.com/user/repos?per_page=100&page=${page}&sort=updated`, {
      signal,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }
    }),
    repo => {
      if (!repo.full_name || typeof repo.full_name !== "string" ||
          typeof repo.owner?.login !== "string" || !repo.owner.login ||
          typeof repo.name !== "string" || !repo.name) throw new Error("Invalid GitHub repository");
      const keys = [repo.full_name.toLowerCase()];
      if (repo.id !== undefined) {
        if (!Number.isSafeInteger(repo.id) || repo.id < 1) throw new Error("Invalid repository ID");
        keys.push(String(repo.id));
      }
      return keys;
    }
  );
}

export async function fetchGithubAccount(
  token: string,
  fetchImpl: FetchLike = fetch
): Promise<{ id: unknown; accountLabel: string }> {
  const response = await fetchImpl("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json"
    }
  });
  if (!response.ok) {
    throw new Error(`GitHub account lookup failed with status ${response.status}`);
  }
  const user = (await response.json()) as GithubUser;
  return { id: user.id, accountLabel: user.login ?? "GitHub user" };
}

export async function fetchGithubResources(
  token: string,
  fetchImpl: FetchLike = fetch,
  options: ResourcePageOptions = {}
): Promise<ConnectorResourceOption[]> {
  const repos = await listGithubRepos(token, fetchImpl, options);
  return repos.map((repo) => ({
    id: repo.full_name,
    label: repo.full_name,
    meta: {
      owner: repo.owner.login,
      repo: repo.name,
      slug: repo.full_name
    }
  }));
}

export async function importGithubIssues(options: ResourcePageOptions & {
  onIssueLimit?: () => void;
  token?: string;
  projectsRoot: string;
  fetchImpl?: FetchLike;
  perRepoLimit?: number;
  scope?: { owner?: string; repo?: string };
  totalLimit?: number;
}): Promise<CreateTaskInput[]> {
  if (!options.token) {
    return [];
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const perRepoLimit = options.perRepoLimit ?? 10;
  const totalLimit = options.totalLimit ?? 50;
  const [repos, repoIndex] = await Promise.all([
    listGithubRepos(options.token, fetchImpl, options),
    indexLocalRepos(options.projectsRoot)
  ]);

  const readIssues = issueReader(options);
  const tasks: CreateTaskInput[] = [];
  for (const repo of repos) {
    const { owner, repo: repoName } = options.scope ?? {};
    if (owner && owner.toLowerCase() !== repo.owner.login.toLowerCase()) continue;
    if (repoName && repoName.toLowerCase() !== repo.name.toLowerCase()) continue;
    const issues = await readIssues<GithubIssue>(
      Math.min(perRepoLimit, totalLimit - tasks.length),
      (page, signal) => fetchImpl(
        `https://api.github.com/repos/${repo.full_name}/issues?state=open&per_page=100&page=${page}`,
        { signal, headers: { Authorization: `Bearer ${options.token}`, Accept: "application/vnd.github+json" } }
      ),
      issue => ({ id: issue.number, url: issue.html_url, skip: "pull_request" in issue })
    );
    for (const issue of issues) {
      const bound = bindIssueTask({
        title: `GitHub ${repo.full_name} #${issue.number}: ${issue.title}`,
        issueUrl: issue.html_url,
        source: "github",
        host: "github.com",
        slug: repo.full_name,
        projectsRoot: options.projectsRoot,
        repoIndex
      });
      tasks.push({
        title: `GitHub ${repo.full_name} #${issue.number}: ${issue.title}`,
        description: bound.description,
        agent: "claude",
        source: "github",
        upstream: { provider: "github", project: repo.full_name, id: String(issue.number), url: issue.html_url },
        links: [{ label: `#${issue.number}`, url: issue.html_url }],
        targets: bound.targets
      });
    }
  }
  return tasks;
}
