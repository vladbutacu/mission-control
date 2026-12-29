import type { UpstreamIssue } from "../core/types.ts";
import { hasMcLabel, trustedText, type AutomationSignal } from "./automation-policy.ts";
import type { AutomationSource } from "./automation-sources.ts";
import { ClickUpApiError, ClickUpRateLimitError, readClickUpTaskPage } from "./providers/clickup-client.ts";

interface Origin {
  type?: string;
  source?: string;
  via?: unknown;
  integration_id?: unknown;
  app_id?: unknown;
  bot_id?: unknown;
  is_bot?: boolean;
  is_integration?: boolean;
}
interface Actor extends Origin { id?: number | string }
interface Task extends Origin {
  id?: string;
  list?: { id?: string };
  tags?: Array<{ name: string }>;
  creator?: Actor;
  date_created?: string;
  date_updated?: string;
  description_updated_by?: Actor;
  markdown_description?: string;
  text_content?: string;
  description?: string;
  status?: { type?: string };
}
interface Comment extends Origin {
  id?: string;
  comment_text?: string;
  text?: string;
  date?: string;
  date_updated?: string;
  user?: Actor;
  updated_by?: Actor;
}

function integrationOrigin(value: Origin) {
  return !!(value.is_bot || value.is_integration || value.integration_id || value.app_id || value.bot_id || value.via) ||
    !!value.type && (typeof value.type !== "string" || value.type.toLowerCase() !== "user") ||
    !!value.source && (typeof value.source !== "string" || !["clickup", "web", "mobile", "desktop"].includes(value.source.toLowerCase()));
}

function human(actor?: Actor) {
  if (!actor || integrationOrigin(actor)) return;
  const id = String(actor.id ?? "");
  return /^[1-9]\d*$/.test(id) ? id : undefined;
}

function managedEcho(text: string) {
  return /^Mission Control (?:picked up|completed) this ticket\./i.test(text);
}

function commentAuthor(comment: Comment) {
  if (integrationOrigin(comment) || managedEcho(comment.comment_text ?? comment.text ?? "")) return;
  const author = human(comment.user);
  if (comment.date_updated !== undefined && !/^\d+$/.test(comment.date_updated)) return;
  const edited = !!comment.date_updated && Number(comment.date_updated) > Number(comment.date);
  return author && (!edited || human(comment.updated_by) === author) ? author : undefined;
}

function requestAuthor(comment: Comment, source: AutomationSource, integrationUserId?: string) {
  const author = commentAuthor(comment);
  if (!author || author === integrationUserId) return;
  return trustedText({ body: comment.comment_text ?? comment.text ?? "", author }, source.authors) ? author : undefined;
}

async function getJson<T>(url: string, token: string, fetchImpl: typeof fetch): Promise<T> {
  const response = await fetchImpl(url, { headers: { Authorization: token }, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (response.status === 429) throw new ClickUpRateLimitError();
  if (!response.ok) throw new ClickUpApiError(`ClickUp planning request failed with HTTP ${response.status}.`, response.status, "");
  return await response.json() as T;
}

async function memberOfList(issue: UpstreamIssue, list: string, task: Task, token: string, fetchImpl: typeof fetch) {
  if (task.list?.id === list) return true;
  if (!issue.listIds?.includes(list)) return false;
  for (let page = 1; page <= 20; page++) {
    const response = await readClickUpTaskPage({ token, listId: list, page, fetchImpl, signal: AbortSignal.timeout(15000) });
    const tasks = await response.json() as Array<{ id?: string }>;
    if (tasks.some(row => row.id === issue.id)) return true;
    if (response.headers.get("x-total-pages") || tasks.length < 100) return false;
  }
  throw Error("ClickUp list membership could not be verified.");
}

async function comments(issue: UpstreamIssue, token: string, fetchImpl: typeof fetch) {
  const result: Comment[] = [];
  const seen = new Set<string>();
  let cursor = "";
  for (let page = 0; page < 40; page++) {
    const url = `https://api.clickup.com/api/v2/task/${encodeURIComponent(issue.id)}/comment` +
      (cursor ? "?" + cursor : "");
    const data = await getJson<{ comments?: Comment[] }>(url, token, fetchImpl);
    if (!Array.isArray(data.comments)) throw Error("Incomplete ClickUp comments.");
    for (const comment of data.comments) {
      if (!comment.id || !/^\d+$/.test(comment.date ?? "")) throw Error("Incomplete ClickUp comments.");
      if (seen.has(comment.id)) continue;
      seen.add(comment.id);
      result.push(comment);
    }
    if (data.comments.length < 25) return result;
    const last = data.comments.at(-1)!;
    const next = new URLSearchParams({ start: last.date!, start_id: last.id! }).toString();
    if (cursor === next) break;
    cursor = next;
  }
  throw Error("Incomplete ClickUp comments.");
}

async function verifiedTask(issue: UpstreamIssue, source: AutomationSource, token: string, fetchImpl: typeof fetch) {
  if (issue.provider !== "clickup" || issue.connectionId !== source.connectionId ||
    !/^[a-zA-Z0-9_-]+$/.test(issue.id) || !/^[a-zA-Z0-9_-]+$/.test(source.source)) throw Error("Invalid ClickUp source.");
  const task = await getJson<Task>(`https://api.clickup.com/api/v2/task/${encodeURIComponent(issue.id)}`, token, fetchImpl);
  if (task.id !== issue.id || !await memberOfList(issue, source.source, task, token, fetchImpl)) throw Error("ClickUp list membership changed.");
  return task;
}

export async function clickupRequests(issue: UpstreamIssue, source: AutomationSource, token: string,
  fetchImpl: typeof fetch = fetch, integrationUserId?: string) {
  const task = await verifiedTask(issue, source, token, fetchImpl);
  if (task.status?.type === "closed") return [];
  return (await comments(issue, token, fetchImpl)).filter(comment =>
    Number(comment.date) > source.since && !!requestAuthor(comment, source, integrationUserId))
    .sort((a, b) => Number(a.date) - Number(b.date) || a.id!.localeCompare(b.id!))
    .map(comment => ({ id: comment.id!, date: comment.date!, text: comment.comment_text ?? comment.text ?? "" }));
}

export async function clickupSignal(issue: UpstreamIssue, source: AutomationSource, token: string,
  retiredAt?: number, fetchImpl: typeof fetch = fetch, integrationUserId?: string): Promise<AutomationSignal | undefined> {
  const task = await verifiedTask(issue, source, token, fetchImpl);
  if (task.status?.type === "closed") return;
  if (retiredAt === undefined) {
    if (hasMcLabel((task.tags ?? []).map(tag => tag.name))) return { kind: "MC label", id: "MC" };
    const author = human(task.creator);
    const edited = !task.date_created || !task.date_updated || task.date_created !== task.date_updated;
    if (!integrationOrigin(task) && author !== integrationUserId && trustedText({ body: task.markdown_description ?? task.text_content ?? task.description ?? "",
      author, edited, editor: human(task.description_updated_by) }, source.authors)) {
      return { kind: "@mc description", id: issue.id, author };
    }
  }
  const requests = (await comments(issue, token, fetchImpl)).filter(comment =>
    Number(comment.date) > source.since && !!requestAuthor(comment, source, integrationUserId));
  for (const comment of requests) {
    if (Number(comment.date) > (retiredAt ?? 0)) return { kind: "@mc comment", id: comment.id!,
      author: requestAuthor(comment, source, integrationUserId), text: comment.comment_text ?? comment.text ?? "" };
  }
}
