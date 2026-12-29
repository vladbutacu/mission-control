import { eventStarts, received } from "./activity.ts";
import { googleChanges, type GoogleDelta, type MailBacklog } from "./changes.ts";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import type { GoogleCalendar } from "../../shared/google-connectors.ts";

export type GoogleScopes = { gmail: boolean; calendar: boolean; drive?: boolean; send?: boolean; calendarWrite?: boolean };
export type GoogleReads = {
  received(from: number, until: number, signal: AbortSignal): Promise<number[]>;
  eventStarts(calendarId: string, from: number, until: number, signal: AbortSignal): ReturnType<typeof eventStarts>;
  changes(calendarId: string | undefined, cursor: string | undefined, signal: AbortSignal, backlog?: MailBacklog): Promise<GoogleDelta>;
  searchMail(query: string, page: string | undefined, signal: AbortSignal): Promise<unknown>;
  readMail(id: string, signal: AbortSignal): Promise<unknown>;
  thread(id: string, signal: AbortSignal): Promise<unknown>;
  event(calendarId: string, eventId: string, signal: AbortSignal): Promise<{
    title: string; from: string; until: string; version: string; startTimeZone?: string; endTimeZone?: string;
    attendees: string[]; attendeesOmitted: boolean; writable: boolean; allDay: boolean; recurring: boolean;
  }>;
  calendars(signal: AbortSignal): Promise<(GoogleCalendar & { writable: boolean })[]>;
  events(calendarId: string, from: string, to: string, query: string | undefined, page: string | undefined, signal: AbortSignal): Promise<unknown>;
};

export function requireGoogle(value: unknown): asserts value {
  if (!value) throw Error("Google unavailable");
}

export function record(value: unknown) {
  requireGoogle(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function string(value: unknown) {
  requireGoogle(typeof value === "string" && value.trim());
  return value;
}

export function entries(value: unknown) {
  if (value === undefined) return [];
  requireGoogle(Array.isArray(value));
  return value.map(record);
}

export function messageUrl(id: string, format: "metadata" | "full") {
  requireGoogle(/^[a-zA-Z0-9_-]+$/.test(id));
  const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages/" + id);
  url.searchParams.set("format", format);
  if (format === "metadata") {
    for (const header of ["Subject", "From", "To", "Cc", "Reply-To", "Date"]) url.searchParams.append("metadataHeaders", header);
  }
  return url;
}

export function header(payload: Record<string, unknown>, key: string) {
  const match = entries(payload["headers"]).find(item => string(item["name"]).toLowerCase() === key);
  return match && typeof match["value"] === "string" ? match["value"] : "";
}

export function recipients(payload: Record<string, unknown>) {
  const to = header(payload, "to");
  const cc = header(payload, "cc");
  const replyTo = header(payload, "reply-to");
  return { ...(to && { to }), ...(cc && { cc }), ...(replyTo && { replyTo }) };
}

const ignored = new Set(["script", "style", "template", "title", "noscript", "iframe", "object", "svg", "canvas"]);
const blocks = new Set(["p", "div", "br", "hr", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "section"]);

function htmlText(html: string) {
  const chunks: string[] = [];
  function visit(node: DefaultTreeAdapterTypes.ChildNode, depth: number) {
    requireGoogle(depth < 256);
    if ("value" in node) chunks.push(node.value.replace(/\s+/g, " "));
    if (!("tagName" in node) || ignored.has(node.tagName) ||
      node.attrs.some(attr => attr.name === "hidden" || (attr.name === "aria-hidden" && attr.value === "true"))) return;
    const block = blocks.has(node.tagName);
    if (block) chunks.push("\n");
    for (const child of node.childNodes) visit(child, depth + 1);
    if (block) chunks.push("\n");
    if (node.tagName === "td" || node.tagName === "th") chunks.push("\t");
  }
  for (const child of parseFragment(html).childNodes) visit(child, 0);
  return chunks.join("").split("\n").map(line => line.trim()).filter(Boolean).join("\n");
}

function bodyText(part: Record<string, unknown>, depth = 0): string {
  requireGoogle(depth < 64);
  if (part["filename"] || /^attachment/i.test(header(part, "content-disposition"))) return "";
  const parts = entries(part["parts"]);
  const mime = part["mimeType"];
  if (mime === "multipart/alternative") {
    const preferred = parts.filter(child => child["mimeType"] === "text/plain");
    const others = parts.filter(child => child["mimeType"] !== "text/plain");
    for (const child of [...preferred, ...others]) {
      const text = bodyText(child, depth + 1);
      if (text.trim()) return text;
    }
    return "";
  }
  if (parts.length) return parts.map(child => bodyText(child, depth + 1)).filter(Boolean).join("\n");
  if (mime !== "text/plain" && mime !== "text/html") return "";
  const body = record(part["body"]);
  if (body["attachmentId"] || !body["data"]) return "";
  const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(header(part, "content-type"))?.[1];
  try {
    const decoded = new TextDecoder(charset).decode(Buffer.from(string(body["data"]), "base64url"));
    return mime === "text/html" ? htmlText(decoded) : decoded;
  } catch {
    throw Error("Google unavailable");
  }
}

function message(item: Record<string, unknown>, full: boolean) {
  const payload = record(item["payload"]);
  const info = {
    id: string(item["id"]), threadId: string(item["threadId"]), subject: header(payload, "subject"),
    from: header(payload, "from"), to: "", ...recipients(payload), date: header(payload, "date")
  };
  if (!full) return { ...info, snippet: item["snippet"] };
  const text = bodyText(payload);
  return text.trim() ? { ...info, text } : { ...info, bodyStatus: "unavailable" };
}

function instant(value: string) {
  requireGoogle(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value));
  return Date.parse(value);
}

function nextPage(page: Record<string, unknown>) {
  return page["nextPageToken"] === undefined ? {} : { nextPageToken: string(page["nextPageToken"]) };
}

export type Get = (url: URL, signal: AbortSignal) => Promise<Record<string, unknown>>;

export function googleReads(scopes: GoogleScopes, get: Get, mailbox?: string): GoogleReads {
  return {
    async received(from, until, signal) {
      if (!scopes.gmail) throw Error("Google denied");
      return received(get, from, until, signal, mailbox);
    },
    async eventStarts(calendarId, from, until, signal) {
      if (!scopes.calendar) throw Error("Google denied");
      return eventStarts(get, calendarId, from, until, signal);
    },
    async changes(calendarId, cursor, signal, backlog) {
      if (!(calendarId === undefined ? scopes.gmail : scopes.calendar)) throw Error("Google denied");
      return googleChanges(get, calendarId, cursor, signal, backlog);
    },
    async searchMail(query, page, signal) {
      if (!scopes.gmail) throw Error("Google denied");
      const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
      url.searchParams.set("q", string(query));
      url.searchParams.set("maxResults", "10");
      if (page) url.searchParams.set("pageToken", page);
      const result = await get(url, signal);
      const messages = await Promise.all(entries(result["messages"]).map(async item => {
        const metadata = await get(messageUrl(string(item["id"]), "metadata"), signal);
        return message(metadata, false);
      }));
      return { messages, ...nextPage(result) };
    },
    async thread(id, signal) {
      if (!scopes.gmail) throw Error("Google denied");
      requireGoogle(/^[a-zA-Z0-9_-]+$/.test(id));
      const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/threads/" + id);
      url.searchParams.set("format", "metadata");
      for (const name of ["From", "To", "Cc", "Bcc", "Reply-To", "Subject", "Message-ID"]) url.searchParams.append("metadataHeaders", name);
      return get(url, signal);
    },
    async readMail(id, signal) {
      if (!scopes.gmail) throw Error("Google denied");
      return message(await get(messageUrl(id, "full"), signal), true);
    },
    async calendars(signal) {
      if (!scopes.calendar) throw Error("Google denied");
      const calendars: (GoogleCalendar & { writable: boolean })[] = [];
      const seen = new Set<string>();
      const url = new URL("https://www.googleapis.com/calendar/v3/users/me/calendarList");
      url.search = new URLSearchParams({
        minAccessRole: "reader", showHidden: "true", maxResults: "250",
          fields: "nextPageToken,items(id,summary,summaryOverride,primary,accessRole,deleted,timeZone)"
      }).toString();
      while (true) {
        const result = await get(new URL(url), signal);
        for (const item of entries(result["items"])) {
          const role = item["accessRole"];
          if (item["deleted"] || (role !== "reader" && role !== "writer" && role !== "owner")) continue;
          const id = string(item["id"]);
          const label = string(item["summaryOverride"] || item["summary"] || id);
          calendars.push({ id, label, primary: item["primary"] === true,
            writable: ["writer", "owner"].includes(String(item["accessRole"])),
            ...(typeof item["timeZone"] === "string" && { timeZone: item["timeZone"] }) });
        }
        const { nextPageToken } = nextPage(result);
        if (!nextPageToken) return calendars;
        requireGoogle(!seen.has(nextPageToken));
        seen.add(nextPageToken);
        url.searchParams.set("pageToken", nextPageToken);
      }
    },
    async event(calendarId, eventId, signal) {
      requireGoogle(scopes.calendar && calendarId !== "." && calendarId !== ".." && /^[a-zA-Z0-9_-]+$/.test(eventId));
      const url = new URL("https://www.googleapis.com/calendar/v3/calendars/" +
        encodeURIComponent(string(calendarId)) + "/events/" + encodeURIComponent(eventId));
      url.searchParams.set("fields", "id,etag,summary,status,start,end,attendees(email,responseStatus),attendeesOmitted,recurrence,recurringEventId,locked");
      const event = await get(url, signal);
      requireGoogle(event["id"] === eventId && ["confirmed", "tentative"].includes(string(event["status"])));
      const start = record(event["start"]);
      const end = record(event["end"]);
      const allDay = typeof start["date"] === "string" || typeof end["date"] === "string";
      const from = string(allDay ? start["date"] : start["dateTime"]);
      const until = string(allDay ? end["date"] : end["dateTime"]);
      if (!allDay) requireGoogle(instant(from) < instant(until));
      const attendees = entries(event["attendees"]).map(row => string(row["email"]));
      return { title: string(event["summary"]), from, until, version: string(event["etag"]),
        ...(typeof start["timeZone"] === "string" && { startTimeZone: start["timeZone"] }),
        ...(typeof end["timeZone"] === "string" && { endTimeZone: end["timeZone"] }),
        attendees, attendeesOmitted: event["attendeesOmitted"] === true,
        writable: event["locked"] !== true, allDay, recurring: !!event["recurrence"] || !!event["recurringEventId"] };
    },
    async events(calendarId, from, to, query, page, signal) {
      if (!scopes.calendar) throw Error("Google denied");
      requireGoogle(instant(from) < instant(to));
      requireGoogle(calendarId !== "." && calendarId !== "..");
      const id = encodeURIComponent(string(calendarId));
      const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${id}/events`);
      url.search = new URLSearchParams({
        timeMin: from, timeMax: to, singleEvents: "true", orderBy: "startTime", maxResults: "25",
        fields: "nextPageToken,timeZone,items(id,summary,start,end,status,location,description)"
      }).toString();
      if (query) url.searchParams.set("q", query);
      if (page) url.searchParams.set("pageToken", page);
      const result = await get(url, signal);
      return { events: entries(result["items"]), timeZone: result["timeZone"], ...nextPage(result) };
    }
  };
}
