import { afterEach, expect, it, vi } from "vitest";
import { restoreGoogle } from "../src/connectors/google/oauth.ts";

const signal = new AbortController().signal;
afterEach(() => { vi.unstubAllGlobals(); });

function provider(...pages: unknown[]) {
  const calls: URL[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    calls.push(url);
    const page = pages.shift();
    return page instanceof Response ? page : Response.json(page);
  });
  const { reads } = restoreGoogle({ clientId: "test" }, { gmail: true, calendar: true }, {
    email: "test@example.invalid", subject: "test", tokens: { access: "test", expires: Date.now() + 120000, refresh: undefined }
  });
  return { calls, reads };
}

const arrival = { message: { id: "a1" } };
const metadata = { id: "a1", historyId: "9007199254740995", labelIds: ["INBOX"], threadId: "thread",
  payload: { headers: [{ name: "Subject", value: "Meeting" }] } };

it("reads one arrival from an exact saved history ID using metadata only", async () => {
  const { reads, calls } = provider({ historyId: "9007199254740996", history: [
    { messagesAdded: [arrival, arrival] }
  ] }, metadata);
  const delta = await reads.changes(undefined, "9007199254740993", signal);
  expect(delta).toEqual({ cursor: "9007199254740996", changes: [
    { id: "a1", revision: "9007199254740995", deleted: false, summary: "Meeting", threadId: "thread" }
  ] });
  expect(calls).toHaveLength(2);
  expect(calls[0]?.searchParams.get("startHistoryId")).toBe("9007199254740993");
  expect(calls[1]?.searchParams.get("format")).toBe("metadata");
});

it("preserves who a notification addressed and copied separately from its preview", async () => {
  const { reads, calls } = provider({ historyId: "9007199254740996", history: [{ messagesAdded: [arrival] }] },
    { ...metadata, snippet: "Robin Coordinator asks if the venue is open.", payload: { headers: [
      { name: "To", value: "venue@example.test" }, { name: "Cc", value: "test@example.invalid" },
      { name: "Reply-To", value: "thread@example.test" },
    ] } });
  const { changes } = await reads.changes(undefined, "9007199254740993", signal);
  expect(calls[1]?.searchParams.getAll("metadataHeaders")).toEqual(expect.arrayContaining(["To", "Cc", "Reply-To"]));
  expect(changes[0]).toMatchObject({ to: "venue@example.test", cc: "test@example.invalid", replyTo: "thread@example.test" });
});

it("keeps distribution lists out of a batch preview and available on the original email", async () => {
  const cc = Array.from({ length: 2000 }, (_, i) => `user${i}@example.test`).join(", ");
  const large = { ...metadata, payload: { headers: [{ name: "Cc", value: cc }] } };
  const { reads } = provider({ historyId: "9007199254740996", history: [
    { messagesAdded: [arrival, { message: { id: "a2" } }] },
  ] }, large, { ...metadata, id: "a2" }, {
    ...large, payload: { ...large.payload, mimeType: "text/plain", body: { data: Buffer.from("Invitation").toString("base64url") } },
  });
  const { changes } = await reads.changes(undefined, "9007199254740993", signal);
  expect(changes).toMatchObject([{ id: "a1", recipientsOmitted: true }, { id: "a2", summary: "Meeting" }]);
  expect(changes[0]).not.toHaveProperty("cc");
  expect(await reads.readMail("a1", signal)).toMatchObject({ cc, text: "Invitation" });
});

it("quietly establishes a checkpoint then catches up arrivals during setup", async () => {
  const { reads, calls } = provider({ historyId: "20" },
    { historyId: "21", history: [{ messagesAdded: [arrival] }, { labelsRemoved: [{ message: { id: "old" }, labelIds: ["UNREAD"] }] }] }, metadata);
  expect((await reads.changes(undefined, undefined, signal)).changes.map(item => item.id)).toEqual(["a1"]);
  expect(calls[1]?.searchParams.get("startHistoryId")).toBe("20");
  expect(calls).toHaveLength(3);
});

it("retains moves and missing messages as withdrawals", async () => {
  const { reads } = provider({ historyId: "21", history: [{ labelsRemoved: [{ ...arrival, labelIds: ["INBOX"] }],
    messagesAdded: [{ message: { id: "gone" } }] }] }, new Response(null, { status: 404 }));
  expect((await reads.changes(undefined, "20", signal)).changes).toEqual(expect.arrayContaining([
    { id: "a1", deleted: true, revision: "21" }, { id: "gone", deleted: true, revision: "21" }
  ]));
});

it("pages only the selected calendar and retains exceptions and cancellations", async () => {
  const event = { id: "e", etag: "v", status: "confirmed", summary: "Lunch", start: { date: "2026-12-19" } };
  const { reads, calls } = provider({ items: [event], nextSyncToken: "base" },
    { items: [event], nextPageToken: "page" }, { items: [event, { id: "e_1", status: "cancelled" }], nextSyncToken: "next" });
  expect(await reads.changes("team/a", undefined, signal)).toEqual({ cursor: "base", changes: [] });
  expect(await reads.changes("team/a", "base", signal)).toEqual({ cursor: "next", changes: [
    { id: "e", revision: "v", deleted: false, summary: "Lunch", when: "2026-12-19" },
    expect.objectContaining({ id: "e_1", deleted: true })
  ] });
  for (const url of calls.slice(1)) {
    expect(url.pathname).toContain("/team%2Fa/events");
    expect(url.searchParams.get("syncToken")).toBe("base");
    expect(url.searchParams.has("timeMin")).toBe(false);
  }
  expect(calls[2]?.searchParams.get("pageToken")).toBe("page");
});

it("distinguishes expired cursors from backoff and incomplete pages", async () => {
  const { GoogleReset } = await import("../src/connectors/google/changes.ts");
  const { reads } = provider(new Response(null, { status: 404 }), new Response(null, { status: 410 }),
    new Response("private", { status: 429, headers: { "Retry-After": "12" } }),
    { nextPageToken: "loop" }, { nextPageToken: "loop" }, {});
  await expect(reads.changes(undefined, "20", signal)).rejects.toBeInstanceOf(GoogleReset);
  await expect(reads.changes("a", "base", signal)).rejects.toBeInstanceOf(GoogleReset);
  await expect(reads.changes("a", "base", signal)).rejects.toMatchObject({ retryAfterMs: 12000, message: "Google unavailable" });
  await expect(reads.changes("a", "base", signal)).rejects.toThrow("Google unavailable");
  await expect(reads.changes("a", "base", signal)).rejects.toThrow("Google unavailable");
});

it("withdraws a message whose last label disappeared and refuses aborted work", async () => {
  const { reads, calls } = provider({ historyId: "21", history: [{ messagesAdded: [arrival] }] }, { id: "a1", historyId: "21", threadId: "thread" });
  await expect(reads.changes(undefined, "20", signal)).resolves.toEqual({
    cursor: "21", changes: [{ id: "a1", deleted: true, revision: "21" }]
  });
  await expect(reads.changes("team", "base", AbortSignal.abort())).rejects.toThrow("Google unavailable");
  expect(calls).toHaveLength(2);
});

it("drains more than 500 changes across pages without losing the previous checkpoint", async () => {
  const messagesAdded = Array.from({ length: 501 }, (_, i) => ({ message: { id: String(i) } }));
  const items = messagesAdded.map(({ message }) => ({ ...metadata, id: message.id }));
  const { reads, calls } = provider({ historyId: "900", history: [{ messagesAdded }], nextPageToken: "second" },
    ...items, { historyId: "901", history: [{ messagesDeleted: [arrival] }] });
  let batch = await reads.changes(undefined, "20", signal);
  const changes = [...batch.changes];
  while (batch.backlog) {
    expect(batch.cursor).toBe("20");
    expect(batch.changes.length).toBeLessThanOrEqual(32);
    batch = await reads.changes(undefined, batch.cursor, signal, batch.backlog);
    changes.push(...batch.changes);
  }
  expect(batch.cursor).toBe("901");
  expect(calls.at(-1)?.searchParams.get("pageToken")).toBe("second");
  expect(changes.map(item => item.id)).toEqual([...items.map(item => item.id), "a1"]);
  expect(changes.at(-1)?.deleted).toBe(true);
});

it("stops a looping Gmail continuation without advancing past the missing page", async () => {
  const page = { historyId: "22", nextPageToken: "repeat" };
  const { reads } = provider(page, page);
  const first = await reads.changes(undefined, "20", signal);
  expect(first.cursor).toBe("20");
  await expect(reads.changes(undefined, first.cursor, signal, first.backlog)).rejects.toThrow("Google unavailable");
});

it("advances beyond a hundred distinct Gmail pages without resetting history", async () => {
  const { reads } = provider(...Array.from({ length: 102 }, (_, i) => ({
    historyId: "999", ...(i < 101 && { nextPageToken: String(i + 1) }),
  })));
  let batch = await reads.changes(undefined, "20", signal);
  for (let i = 0; i < 101; i++) batch = await reads.changes(undefined, batch.cursor, signal, batch.backlog);
  expect(batch).toEqual({ cursor: "999", changes: [] });
});

it("restarts history from the saved cursor if Gmail rejects a page token", async () => {
  const { reads, calls } = provider({ historyId: "22", nextPageToken: "invalid" },
    new Response(null, { status: 400 }), { historyId: "23", history: [{ messagesDeleted: [arrival] }] });
  const first = await reads.changes(undefined, "20", signal);
  const resumed = await reads.changes(undefined, first.cursor, signal, first.backlog);
  expect(resumed).toEqual({ cursor: "23", changes: [{ id: "a1", deleted: true, revision: "23" }] });
  expect(calls.at(-1)?.searchParams.get("startHistoryId")).toBe("20");
  expect(calls.at(-1)?.searchParams.has("pageToken")).toBe(false);
});
