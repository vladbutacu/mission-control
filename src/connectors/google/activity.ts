import { entries, messageUrl, record, requireGoogle, string, type Get } from "./reads.ts";

function range(from: number, until: number) {
  requireGoogle(Number.isSafeInteger(from) && Number.isSafeInteger(until) && from < until &&
    Number.isFinite(new Date(from).getTime()) && Number.isFinite(new Date(until).getTime()));
}

async function* pages(get: Get, url: URL, field: "items" | "messages", signal: AbortSignal) {
  const tokens = new Set<string>();
  while (true) {
    signal.throwIfAborted();
    const page = record(await get(new URL(url), signal));
    signal.throwIfAborted();
    requireGoogle(!Object.hasOwn(page, "error"));
    // Gmail omits the repeated field on empty pages. The mask deliberately omits estimates.
    if (!Array.isArray(page[field])) {
      requireGoogle(field === "messages" && Object.keys(page).every(key => key === "nextPageToken"));
    }
    const token = page["nextPageToken"] === undefined ? undefined : string(page["nextPageToken"]);
    if (token) {
      requireGoogle(!tokens.has(token));
      tokens.add(token);
    }
    yield entries(page[field]);
    if (!token) return;
    url.searchParams.set("pageToken", token);
  }
}

async function receipt(get: Get, id: string, signal: AbortSignal, mailbox?: string) {
  const url = messageUrl(id, "metadata");
  url.searchParams.set("metadataHeaders", "Delivered-To");
  url.searchParams.set("fields", "id,internalDate,labelIds,payload(headers)");
  const metadata = await get(url, signal);
  signal.throwIfAborted();
  const raw = string(metadata["internalDate"]);
  const at = Number(raw);
  requireGoogle(metadata["id"] === id && /^\d+$/.test(raw) && Number.isSafeInteger(at) && Number.isFinite(new Date(at).getTime()));
  const labels = metadata["labelIds"] === undefined ? [] : metadata["labelIds"];
  requireGoogle(Array.isArray(labels) && labels.every(label => typeof label === "string" && label && label.trim() === label));
  if (labels.includes("DRAFT") || labels.includes("TRASH") || labels.includes("SPAM")) return;
  // Archiving a message sent to oneself removes INBOX but preserves the delivery header.
  if (labels.includes("SENT") && !labels.includes("INBOX")) {
    const headers = entries(record(metadata["payload"] ?? {})["headers"]);
    if (!mailbox || !headers.some(h => string(h["name"]).toLowerCase() === "delivered-to" &&
        string(h["value"]).trim().toLowerCase() === mailbox.toLowerCase())) return;
  }
  return at;
}

export async function received(get: Get, from: number, until: number, signal: AbortSignal, mailbox?: string) {
  range(from, until);
  const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
  url.search = new URLSearchParams({
    q: "after:" + (Math.floor(from / 1000) - 1) + " before:" + Math.ceil(until / 1000),
    maxResults: "500", fields: "messages(id),nextPageToken",
  }).toString();
  const seen = new Set<string>();
  const times: number[] = [];
  for await (const rows of pages(get, url, "messages", signal)) {
    const ids: string[] = [];
    for (const row of rows) {
      const id = string(row["id"]);
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    for (let i = 0; i < ids.length; i += 5) {
      signal.throwIfAborted();
      const batch = await Promise.all(ids.slice(i, i + 5).map(id => receipt(get, id, signal, mailbox)));
      for (const at of batch) if (at !== undefined && at >= from && at < until) times.push(at);
    }
  }
  signal.throwIfAborted();
  return times;
}

function day(value: string) {
  requireGoogle(/^\d{4}-\d\d-\d\d$/.test(value) && new Date(value).toISOString().startsWith(value));
  return value;
}

function eventStart(value: unknown) {
  const start = record(value);
  if (start["date"] !== undefined) {
    requireGoogle(start["dateTime"] === undefined);
    return day(string(start["date"]));
  }
  const timestamp = string(start["dateTime"]);
  requireGoogle(/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(timestamp));
  day(timestamp.slice(0, 10));
  const at = Date.parse(timestamp);
  requireGoogle(Number.isFinite(at));
  return at;
}

export async function eventStarts(get: Get, calendarId: string, from: number, until: number, signal: AbortSignal) {
  range(from, until);
  requireGoogle(calendarId !== "." && calendarId !== "..");
  const id = encodeURIComponent(string(calendarId));
  const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${id}/events`);
  // Calendar-local all-day dates can differ from the requested zone by over 24 hours.
  const margin = 2 * 86_400_000;
  url.search = new URLSearchParams({
    timeMin: new Date(from - margin).toISOString(), timeMax: new Date(until + margin).toISOString(),
    singleEvents: "true", maxResults: "2500", fields: "nextPageToken,items(id,status,start(date,dateTime))",
  }).toString();
  const starts = new Map<string, number | string | null>();
  for await (const rows of pages(get, url, "items", signal)) {
    for (const row of rows) {
      const key = string(row["id"]);
      const status = row["status"];
      requireGoogle(status === "cancelled" || status === "confirmed" || status === "tentative");
      const at = status === "cancelled" ? null : eventStart(row["start"]);
      requireGoogle(!starts.has(key) || starts.get(key) === at);
      starts.set(key, at);
    }
  }
  signal.throwIfAborted();
  return [...starts].flatMap(([id, start]) =>
    typeof start === "string" || (start !== null && start >= from && start < until) ? [{ id, start }] : []);
}
