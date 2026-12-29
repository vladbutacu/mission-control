import { parseGitIssueUrl } from "./repo-bind.ts";
import type { UpstreamIssue } from "../core/types.ts";

interface IssueState {
  title?: string;
  closed: boolean;
  listId?: string;
  description?: string;
}

export function issueEndpoint(source: UpstreamIssue): string {
  if (source.provider === "clickup" && /^[a-zA-Z0-9_-]+$/.test(source.id)) {
    return `https://api.clickup.com/api/v2/task/${source.id}`;
  }
  if (/^[1-9]\d*$/.test(source.id)) {
    if (source.provider === "github" && source.project && /^[\w.-]+\/[\w.-]+$/.test(source.project)
        && !source.project.split("/").some(part => part === "." || part === "..")) {
      return `https://api.github.com/repos/${source.project}/issues/${source.id}`;
    }
    if (source.provider === "gitlab" && source.project && /^(?:[0-9]+|[\w.-]+(?:\/[\w.-]+)+)$/.test(source.project)
        && !source.project.split("/").some(part => part === "." || part === "..")) {
      return `https://gitlab.com/api/v4/projects/${encodeURIComponent(source.project)}/issues/${source.id}`;
    }
  }
  throw new Error("Invalid upstream issue identity");
}

interface Status { type?: string; status?: string }
interface ProviderRecord {
  title?: string;
  name?: string;
  id?: string;
  number?: number;
  iid?: number;
  project_id?: number;
  web_url?: string;
  state?: string;
  status?: Status;
  list?: { id?: string };
  statuses?: Status[];
  body?: string;
  description?: string;
  markdown_description?: string;
}

async function request(
  source: UpstreamIssue, url: string, token: string, fetchImpl: typeof fetch, method = "GET", body?: Record<string, string>
): Promise<ProviderRecord> {
  const response = await fetchImpl(url, {
    method,
    headers: {
      Authorization: source.provider === "clickup" ? token : `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (!response.ok) throw new Error(`${source.provider} returned HTTP ${response.status}`);
  return await response.json() as ProviderRecord;
}

function parseState(source: UpstreamIssue, record: ProviderRecord): IssueState {
  if (source.provider === "gitlab") {
    const expected = parseGitIssueUrl("gitlab", source.url);
    const actual = record.web_url ? parseGitIssueUrl("gitlab", record.web_url) : undefined;
    if ((/^\d+$/.test(source.project ?? "") &&
        String(record.project_id) !== source.project) ||
        (record.web_url !== undefined && (!expected || !actual || expected.slug !== actual.slug || actual.id !== source.id))) {
      throw new Error("gitlab did not confirm the linked issue's identity");
    }
  }
  if (source.provider === "clickup" && record.id === source.id) {
    if (record.status?.type === "closed") return { closed: true };
    if (["open", "custom", "done"].includes(record.status?.type ?? "")) {
      return { closed: false, ...(record.list?.id ? { listId: record.list.id } : {}) };
    }
  }
  if (source.provider === "github" && "pull_request" in record) throw new Error("This GitHub item is a pull request");
  const matches = (source.provider === "github" && String(record.number) === source.id)
    || (source.provider === "gitlab" && String(record.iid) === source.id);
  if (matches && record.state === "closed") return { closed: true };
  if (matches && record.state === (source.provider === "github" ? "open" : "opened")) return { closed: false };
  throw new Error(`${source.provider} did not confirm the linked issue's state`);
}

export async function readIssueState(source: UpstreamIssue, token: string, fetchImpl = fetch): Promise<IssueState> {
  const record = await request(source, issueEndpoint(source), token, fetchImpl);
  const state = parseState(source, record);
  const description = record.markdown_description ?? record.description ?? record.body;
  const title = source.provider === "clickup" ? record.name : record.title;
  return { ...state, ...(typeof title === "string" && title.trim() ? { title } : {}), ...(typeof description === "string" && description.trim() ? { description } : {}) };
}

export async function closeIssue(
  source: UpstreamIssue, remote: IssueState, token: string, fetchImpl: typeof fetch, beforeWrite: () => Promise<void>
): Promise<void> {
  let body: Record<string, string>;
  if (source.provider === "clickup") {
    if (!remote.listId || !/^\d+$/.test(remote.listId)) throw new Error("ClickUp did not return the task's list ID");
    const list = await request(source, `https://api.clickup.com/api/v2/list/${remote.listId}`, token, fetchImpl);
    const terminal = list.statuses?.filter(status => status.type === "closed");
    if (terminal?.length !== 1 || !terminal[0]?.status) throw new Error("ClickUp list has no unique closed status");
    body = { status: terminal[0].status };
  } else {
    body = source.provider === "github" ? { state: "closed" } : { state_event: "close" };
  }
  await beforeWrite();
  const record = await request(source, issueEndpoint(source), token, fetchImpl, source.provider === "github" ? "PATCH" : "PUT", body);
  if (!parseState(source, record).closed) throw new Error(`${source.provider} did not confirm closure`);
}
