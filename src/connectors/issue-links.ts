import type { HarnessTask, UpstreamIssue } from "../core/types.ts";
import { legacyLink } from "./legacy-issue-links.ts";
import { parseGitIssueUrl } from "./repo-bind.ts";

export function issueKey(issue: UpstreamIssue): string {
  const project = issue.provider === "github" ? issue.project?.toLowerCase() : issue.project;
  return JSON.stringify([issue.connectionId, issue.provider, project, issue.id]);
}

export function repositoryKey(provider: UpstreamIssue["provider"], url: string): string | undefined {
  if (provider !== "github" && provider !== "gitlab") return;
  const ref = parseGitIssueUrl(provider, url);
  return ref && `https://${ref.host}/${ref.slug}`.toLowerCase();
}

function numericProject(issue: UpstreamIssue) {
  return issue.provider === "gitlab" && /^\d+$/.test(issue.project ?? "");
}

export function issueIdentity(issue: UpstreamIssue): string {
  const project = issue.provider === "clickup" ? null
    : numericProject(issue) ? `id:${issue.project}` : repositoryKey(issue.provider, issue.url) ?? issue.project;
  return JSON.stringify([issue.provider, issue.connectionId, project, issue.id]);
}

export function activeLink(task: HarnessTask): boolean {
  return !task.upstream?.closedAt && (!task.resolution || (task.resolution === "completed" && Boolean(task.upstream)));
}

export function indexIssueLinks(tasks: HarnessTask[], legacyOwners: ReadonlyMap<string, string | undefined>) {
  const links = new Map<string, { ids: Set<string>; closedAt: string }>();
  for (const task of tasks) {
    const source = task.upstream ?? legacyLink(task);
    if (!source) continue;
    const connectionId = source.connectionId ?? legacyOwners.get(source.provider);
    if (!connectionId) continue;
    const key = issueIdentity({ ...source, connectionId });
    const link = links.get(key) ?? { ids: new Set<string>(), closedAt: "" };
    if (source.closedAt && source.closedAt > link.closedAt) link.closedAt = source.closedAt;
    if (activeLink(task)) link.ids.add(task.id);
    links.set(key, link);
  }
  return (issue: UpstreamIssue, verified: string) => {
    const link = links.get(issueIdentity(issue));
    // Older GitLab links have a path, but numeric project IDs survive renames and path reuse.
    const legacy = numericProject(issue) ? links.get(issueIdentity({ ...issue, project: "" })) : undefined;
    if ((link?.closedAt || "") >= verified || (legacy?.closedAt || "") >= verified) return null;
    const ids = new Set(link?.ids);
    if (legacy) for (const id of legacy.ids) ids.add(id);
    return { taskId: ids.size === 1 ? [...ids][0] : undefined, ambiguousLink: ids.size > 1 };
  };
}
