import { listResourcePages, type ResourcePageOptions } from "./resource-pages.ts";
import { scanIssuePages } from "./issue-pages.ts";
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
  labels?: ({ name?: string } | string)[];
  updated_at?: string;
  body?: string;
}

function listGithubRepos(token: string, fetchImpl: FetchLike, options: ResourcePageOptions) {
  return listResourcePages<GithubRepo>(
    options,
    (page, signal) => fetchImpl(`https://api.github.com/user/repos?per_page=100&page=${page}&sort=full_name&direction=asc`, {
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
  token?: string;
  projectsRoot: string;
  fetchImpl?: FetchLike;
  scope?: { owner?: string; repo?: string };
  selectedRepository?: string;
}): Promise<CreateTaskInput[]> {
  if (!options.token) {
    return [];
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const repoIndex = options.selectedRepository ? new Map<string, string>() : await indexLocalRepos(options.projectsRoot);
  const pairs = await scanIssuePages<GithubRepo, GithubIssue>(options, {
    resources: scan => {
      const selected = options.selectedRepository;
      if (!selected) return listGithubRepos(options.token!, fetchImpl, scan);
      if (!/^[\w.-]+\/[\w.-]+$/.test(selected) || selected.split("/").some(part => part === "." || part === "..")) {
        throw new Error("Invalid selected GitHub repository.");
      }
      return listResourcePages<GithubRepo>(scan, async (_page, signal) => {
        const response = await fetchImpl("https://api.github.com/repos/" + selected, {
          signal, redirect: "error", headers: { Authorization: "Bearer " + options.token, Accept: "application/vnd.github+json" }
        });
        if (!response.ok) return response;
        const repo = await response.json() as GithubRepo;
        if (typeof repo.full_name !== "string" || repo.full_name.toLowerCase() !== selected.toLowerCase() ||
            typeof repo.owner?.login !== "string" || typeof repo.name !== "string") {
          throw new Error("Selected GitHub repository changed.");
        }
        return Response.json([repo]);
      }, repo => [repo.full_name.toLowerCase()]);
    },
    resourceKey: repo => repo.full_name.toLowerCase(),
    selected: repo => (!options.scope?.owner || options.scope.owner.toLowerCase() === repo.owner.login.toLowerCase()) &&
      (!options.scope?.repo || options.scope.repo.toLowerCase() === repo.name.toLowerCase()),
    request: (repo, page, signal) => fetchImpl(
      `https://api.github.com/repos/${repo.full_name}/issues?state=open&per_page=100&page=${page}&sort=created&direction=asc`,
      { signal, headers: { Authorization: `Bearer ${options.token}`, Accept: "application/vnd.github+json" } }
    ),
    issueKey: issue => {
      if (!Number.isSafeInteger(issue.number) || issue.number < 1 || typeof issue.title !== "string" ||
          typeof issue.html_url !== "string" || !issue.html_url) throw new Error("Invalid GitHub issue");
      return String(issue.number);
    },
    include: issue => !("pull_request" in issue) && issue.state !== "closed"
  });
  const tasks: CreateTaskInput[] = [];
  for (const { resource: repo, issue } of pairs) {
      const bound = bindIssueTask({
        title: `GitHub ${repo.full_name} #${issue.number}: ${issue.title}`,
        issueUrl: issue.html_url, source: "github", host: "github.com", slug: repo.full_name,
        projectsRoot: options.projectsRoot, repoIndex
      });
      tasks.push({
        title: `GitHub ${repo.full_name} #${issue.number}: ${issue.title}`,
        description: bound.description, agent: "claude", source: "github",
        upstream: { provider: "github", project: repo.full_name, id: String(issue.number), url: issue.html_url,
          ...(Array.isArray(issue.labels) && { labels: issue.labels.flatMap(label => typeof label === "string" ? [label] : typeof label?.name === "string" ? [label.name] : []) }),
          ...(typeof issue.body === "string" && { description: issue.body }),
          ...(typeof issue.updated_at === "string" && { updatedAt: issue.updated_at }) },
        links: [{ label: `#${issue.number}`, url: issue.html_url }], targets: bound.targets
      });
  }
  return tasks;
}
