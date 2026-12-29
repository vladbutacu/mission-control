import type { UpstreamIssue } from "../core/types.ts";
import { issueEndpoint } from "./issue-closure-provider.ts";
import type { IssueDependencies, IssueRelation } from "./issue-readiness.ts";
import { repositoryKey } from "./issue-links.ts";

interface NativeRelation {
  number?: number;
  iid?: number;
  state?: string;
  title?: string;
  html_url?: string;
  web_url?: string;
  link_type?: string;
}

const hidden = (): IssueRelation => ({ id: "", state: "inaccessible" });

function relation(source: UpstreamIssue, record: NativeRelation): IssueRelation {
  const url = source.provider === "github" ? record.html_url : record.web_url;
  const id = source.provider === "github" ? record.number : record.iid;
  const repo = repositoryKey(source.provider, source.url);
  if (!url || !repo || repositoryKey(source.provider, url) !== repo ||
      !Number.isSafeInteger(id) || !id || id < 1 ||
      !["open", "opened", "closed"].includes(record.state ?? "")) return hidden();
  // Provider URLs must identify the same issue as the returned number.
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !parsed.pathname.endsWith(`/issues/${id}`) ||
        parsed.username || parsed.password || parsed.search || parsed.hash) return hidden();
  } catch { return hidden(); }
  return { id: String(id), state: record.state === "closed" ? "closed" : "open", url,
    ...(typeof record.title === "string" && { title: record.title }) };
}

async function pages(url: string, token: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<NativeRelation[] | null> {
  const result: NativeRelation[] = [];
  try {
    for (let page = 1; page <= 5; page++) {
      const response = await fetchImpl(`${url}?per_page=100&page=${page}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
        redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
      });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      if (!Array.isArray(body) || body.some(item => !item || typeof item !== "object")) return null;
      result.push(...body as NativeRelation[]);
      const link = response.headers.get("link");
      const next = link ? /rel="next"/.test(link) : body.length >= 100;
      if (!next) return result;
    }
  } catch { return null; }
  return null;
}

export async function readIssueDependencies(
  source: UpstreamIssue, token: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal, allowedLists: string[] = []
): Promise<IssueDependencies> {
  const incomplete: IssueDependencies = { complete: false, blockers: [], blocking: [] };
  let endpoint: string;
  try { endpoint = issueEndpoint(source); } catch { return incomplete; }
  if (source.provider === "clickup") return readClickUpDependencies(source, token, fetchImpl, signal, allowedLists);
  if (source.provider === "github") {
    const [blockers, blocking] = await Promise.all([
      pages(`${endpoint}/dependencies/blocked_by`, token, fetchImpl, signal),
      pages(`${endpoint}/dependencies/blocking`, token, fetchImpl, signal)
    ]);
    return { complete: blockers !== null && blocking !== null,
      blockers: (blockers ?? []).map(item => relation(source, item)),
      blocking: (blocking ?? []).map(item => relation(source, item)) };
  }
  if (source.provider === "gitlab") {
    const links = await pages(`${endpoint}/links`, token, fetchImpl, signal);
    if (!links) return incomplete;
    const blockers: IssueRelation[] = [];
    const blocking: IssueRelation[] = [];
    for (const link of links) {
      if (link.link_type === "is_blocked_by") blockers.push(relation(source, link));
      else if (link.link_type === "blocks") blocking.push(relation(source, link));
      else if (link.link_type !== "relates_to") return incomplete;
    }
    return { complete: true, blockers, blocking };
  }
  return incomplete;
}

interface ClickUpDependencyTask {
  id?: string;
  name?: string;
  url?: string;
  list?: { id?: string };
  status?: { type?: string };
  dependencies?: Array<{ task_id?: string; depends_on?: string }>;
}

async function readClickUpDependencies(source: UpstreamIssue, token: string, fetchImpl: typeof fetch,
  signal: AbortSignal | undefined, allowedLists: string[]): Promise<IssueDependencies> {
  const incomplete: IssueDependencies = { complete: false, blockers: [], blocking: [] };
  async function task(id: string): Promise<ClickUpDependencyTask> {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Invalid task identity");
    const response = await fetchImpl(`https://api.clickup.com/api/v2/task/${id}`, {
      headers: { Authorization: token }, redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
    });
    if (!response.ok) throw Error("Task unavailable");
    const value = await response.json() as ClickUpDependencyTask;
    if (value.id !== id) throw Error("Task identity changed");
    return value;
  }
  try {
    const current = await task(source.id);
    if (source.listId && current.list?.id !== source.listId) return incomplete;
    if (!Array.isArray(current.dependencies) || current.dependencies.length > 20 ||
        current.status?.type === "closed" || current.list?.id && !allowedLists.includes(current.list.id)) return incomplete;
    const blockers: IssueRelation[] = [];
    const blocking: IssueRelation[] = [];
    for (const dep of current.dependencies) {
      const isBlocked = dep.task_id === source.id;
      const isBlocking = dep.depends_on === source.id;
      const id = isBlocked ? dep.depends_on : isBlocking ? dep.task_id : undefined;
      if (!id || isBlocked === isBlocking) return incomplete;
      let item = hidden();
      try {
        const related = await task(id);
        const type = related.status?.type;
        const url = related.url ? new URL(related.url) : undefined;
        if (related.list?.id && allowedLists.includes(related.list.id) && url?.protocol === "https:" &&
          url.hostname === "app.clickup.com" && url.pathname === `/t/${id}` &&
          ["open", "custom", "done", "closed"].includes(type ?? "")) {
          item = { id, state: type === "closed" ? "closed" : "open", url: related.url!,
            ...(typeof related.name === "string" && { title: related.name }) };
        }
      } catch { /* An inaccessible dependency cannot be cleared. */ }
      (isBlocked ? blockers : blocking).push(item);
    }
    return { complete: true, blockers, blocking };
  } catch { return incomplete; }
}
