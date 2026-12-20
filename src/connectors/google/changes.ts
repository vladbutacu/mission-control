import { entries, header, messageUrl, recipients, record, requireGoogle, string, type Get } from "./reads.ts";

export type GoogleChange = {
  id: string;
  revision: string;
  deleted: boolean;
  summary?: string;
  when?: string;
  threadId?: string;
  to?: string;
  cc?: string;
  replyTo?: string;
  recipientsOmitted?: true;
};
export type MailBacklog = { revision: string; pages: string[]; remaining: [string, boolean][] };
export type GoogleDelta = { cursor: string; changes: GoogleChange[]; backlog?: MailBacklog };

export class GoogleReset extends Error {
  constructor() { super("Google checkpoint expired"); }
}

type Page = Record<string, unknown>;
type Read = (url: URL) => Promise<Page>;
const previewLength = 512;

function status(error: unknown, code: number) {
  return error instanceof Error && "status" in error && error.status === code;
}

async function pages(read: Read, url: URL, visit: (page: Page) => void, resetCode?: number) {
  const seen = new Set<string>();
  while (seen.size < 100) {
    const page = await read(new URL(url)).catch(error => {
      if (resetCode && status(error, resetCode)) throw new GoogleReset();
      throw error;
    });
    visit(page);
    if (page["nextPageToken"] === undefined) return page;
    const token = string(page["nextPageToken"]);
    requireGoogle(!seen.has(token) && page["nextSyncToken"] === undefined);
    seen.add(token);
    url.searchParams.set("pageToken", token);
  }
  if (resetCode) throw new GoogleReset();
  throw Error("Google unavailable");
}

async function calendar(read: Read, calendarId: string, cursor?: string): Promise<GoogleDelta> {
  requireGoogle(calendarId !== "." && calendarId !== "..");
  const id = encodeURIComponent(string(calendarId));
  const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${id}/events`);
  url.search = new URLSearchParams({
    showDeleted: "true", singleEvents: "false", maxResults: "2500",
    fields: "nextPageToken,nextSyncToken,items(id,etag,status,summary,start)"
  }).toString();
  if (cursor !== undefined) url.searchParams.set("syncToken", string(cursor));
  const changes = new Map<string, GoogleChange>();
  const last = await pages(read, url, page => {
    for (const event of entries(page["items"])) {
      const id = string(event["id"]);
      const deleted = event["status"] === "cancelled";
      requireGoogle(deleted || event["status"] === "confirmed" || event["status"] === "tentative");
      if (!cursor) continue;
      if (deleted) {
        changes.set(id, { id, deleted, revision: "cancelled" });
      } else {
        const start = record(event["start"]);
        const when = string(start["dateTime"] ?? start["date"]);
        const summary = typeof event["summary"] === "string" ? event["summary"].slice(0, previewLength) : "";
        changes.set(id, { id, deleted, revision: string(event["etag"]), when, summary });
      }
    }
  }, cursor ? 410 : undefined);
  return { cursor: string(last["nextSyncToken"]), changes: [...changes.values()] };
}

const gmail = "https://gmail.googleapis.com/gmail/v1/users/me/";

function historyId(value: unknown) {
  const id = string(value);
  requireGoogle(/^\d{1,20}$/.test(id));
  return id;
}

async function baseline(read: Read) {
  const profile = await read(new URL(gmail + "profile?fields=historyId"));
  return historyId(profile["historyId"]);
}

function labels(value: unknown) {
  requireGoogle(Array.isArray(value) && value.every(label => typeof label === "string"));
  return value;
}

function collect(history: Page, pending: Map<string, boolean>) {
  for (const field of ["messagesAdded", "labelsAdded", "labelsRemoved", "messagesDeleted"]) {
    for (const item of entries(history[field])) {
      const id = string(record(item["message"])["id"]);
      if (field === "messagesAdded" || field === "messagesDeleted") {
        pending.set(id, field === "messagesDeleted");
      } else {
        const changed = labels(item["labelIds"]);
        if (changed.includes("INBOX")) pending.set(id, field === "labelsRemoved");
        if (field === "labelsAdded" && (changed.includes("TRASH") || changed.includes("SPAM"))) pending.set(id, true);
      }
    }
  }
}

async function history(read: Read, start: string, pages: string[]): Promise<MailBacklog> {
  const url = new URL(gmail + "history");
  url.searchParams.set("startHistoryId", start);
  const pending = new Map<string, boolean>();
  const token = pages.at(-1);
  if (token) url.searchParams.set("pageToken", token);
  let page: Page;
  try {
    page = await read(url);
  } catch (error) {
    if (token && status(error, 400)) return history(read, start, []);
    if (status(error, 404)) throw new GoogleReset();
    throw error;
  }
  for (const entry of entries(page["history"])) collect(entry, pending);
  const revision = historyId(page["historyId"]);
  requireGoogle(BigInt(revision) >= BigInt(start));
  const next = page["nextPageToken"] === undefined ? undefined : string(page["nextPageToken"]);
  requireGoogle(!next || !pages.includes(next));
  return { revision, pages: next ? [...pages.slice(-99), next] : [], remaining: [...pending] };
}

async function mail(read: Read, cursor?: string, backlog?: MailBacklog): Promise<GoogleDelta> {
  const start = cursor === undefined ? await baseline(read) : historyId(cursor);
  const { revision, remaining, pages } = backlog?.remaining.length ? backlog : await history(read, start, backlog?.pages ?? []);
  const changes: GoogleChange[] = [];
  // Persist the rest with the processed changes. Advance the history cursor only after the final batch.
  const limit = 32;
  for (const [id, removed] of remaining.slice(0, limit)) {
    const item = removed ? undefined : await read(messageUrl(id, "metadata")).catch(error => {
      if (!status(error, 404)) throw error;
      return undefined;
    });
    if (item) {
      requireGoogle(item["id"] === id);
      const version = historyId(item["historyId"]);
      const threadId = string(item["threadId"]);
      const current = item["labelIds"] === undefined ? [] : labels(item["labelIds"]);
      if (current.includes("INBOX") && !current.includes("TRASH") && !current.includes("SPAM")) {
        const payload = record(item["payload"]);
        const summary = [header(payload, "subject"), header(payload, "from"),
          typeof item["snippet"] === "string" ? item["snippet"] : ""].filter(Boolean).join(" · ").slice(0, previewLength);
        const when = header(payload, "date");
        const audience = recipients(payload);
        const preview = Object.values(audience).join("").length > previewLength ? { recipientsOmitted: true as const } : audience;
        changes.push({ id, deleted: false, summary, revision: version, threadId, ...preview, ...(when && { when }) });
        continue;
      }
    }
    changes.push({ id, deleted: true, revision });
  }
  if (remaining.length > limit || pages.length) {
    return { cursor: start, changes, backlog: { revision, pages, remaining: remaining.slice(limit) } };
  }
  return { cursor: revision, changes };
}

export async function googleChanges(get: Get, calendarId: string | undefined, cursor: string | undefined, signal: AbortSignal, backlog?: MailBacklog) {
  const read: Read = async url => {
    requireGoogle(!signal.aborted);
    const page = await get(url, signal);
    requireGoogle(!signal.aborted);
    return page;
  };
  return calendarId === undefined ? mail(read, cursor, backlog) : calendar(read, calendarId, cursor);
}
