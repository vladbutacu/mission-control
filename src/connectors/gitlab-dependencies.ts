import type { UpstreamIssue } from "../core/types.ts";
import { issueEndpoint } from "./issue-closure-provider.ts";
import type { IssueDependencies, IssueRelation } from "./issue-readiness.ts";
import { parseGitIssueUrl } from "./repo-bind.ts";
import { listResourcePages, type ResourceCoverage } from "./providers/resource-pages.ts";

interface GitlabLink {
  project_id?: number;
  iid?: number;
  state?: string;
  title?: string;
  web_url?: string;
  link_type?: string;
}

const hidden = (): IssueRelation => ({ id: "", state: "inaccessible" });

function relation(source: UpstreamIssue, link: GitlabLink): IssueRelation {
  if (!Number.isSafeInteger(link.project_id) || !link.project_id || link.project_id < 1 ||
      !Number.isSafeInteger(link.iid) || !link.iid || link.iid < 1 ||
      !link.web_url || !["opened", "closed"].includes(link.state ?? "")) return hidden();
  const target = parseGitIssueUrl("gitlab", link.web_url);
  const origin = parseGitIssueUrl("gitlab", source.url);
  if (!target || !origin || target.id !== String(link.iid)) return hidden();
  // A project-scoped IID alone cannot identify a linked issue.
  if (/^\d+$/.test(source.project ?? "") &&
      ((String(link.project_id) === source.project) !== (target.slug.toLowerCase() === origin.slug.toLowerCase()))) return hidden();
  return { id: String(link.iid), state: link.state === "closed" ? "closed" : "open", url: link.web_url,
    ...(typeof link.title === "string" && { title: link.title }) };
}

export async function readGitlabDependencies(
  source: UpstreamIssue, token: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal
): Promise<IssueDependencies> {
  const incomplete: IssueDependencies = { complete: false, blockers: [], blocking: [] };
  try {
    if (source.provider !== "gitlab") return incomplete;
    const endpoint = issueEndpoint(source);
    let coverage: ResourceCoverage | undefined;
    const links = await listResourcePages<GitlabLink>({
      maxPages: 5, onCoverage: report => { coverage = report; }
    }, (page, pageSignal) => fetchImpl(`${endpoint}/links?per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: "error",
      signal: signal ? AbortSignal.any([signal, pageSignal]) : pageSignal
    }), link => {
      if (!link || typeof link !== "object") throw Error("Invalid GitLab link");
      return Number.isSafeInteger(link.project_id) && Number.isSafeInteger(link.iid)
        ? [`${link.project_id}:${link.iid}`] : [];
    });
    if (!coverage?.complete) return incomplete;
    const blockers: IssueRelation[] = [];
    const blocking: IssueRelation[] = [];
    for (const link of links) {
      if (link.link_type === "is_blocked_by") blockers.push(relation(source, link));
      else if (link.link_type === "blocks") blocking.push(relation(source, link));
      else if (link.link_type !== "relates_to") return incomplete;
    }
    return { complete: true, blockers, blocking };
  } catch { return incomplete; }
}
