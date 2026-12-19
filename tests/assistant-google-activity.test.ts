import { expect, it, vi } from "vitest";
import { googleReads, type Get } from "../src/connectors/google/reads.ts";

const from = Date.parse("2027-03-27T23:00:00Z");
const until = Date.parse("2027-03-30T12:34:56.789Z");
const signal = new AbortController().signal;
const mail = { gmail: true, calendar: false };
const calendar = { gmail: false, calendar: true };

it("counts individual mailbox receipts across pages, including archived mail, at precise local boundaries", async () => {
  const rows = new Map<string, [number, string[]?]>([
    ["before", [from - 1]], ["one", [from, ["INBOX"]]], ["two", [from + 1]],
    ["archived", [until - 1, ["STARRED"]]], ["sent", [from + 100, ["SENT"]]],
    ["self", [from + 101, ["SENT", "INBOX"]]], ["after", [until]],
    ...["DRAFT", "SPAM", "TRASH"].map((label): [string, [number, string[]]] => [label, [from, ["INBOX", label]]]),
  ]);
  const ids = [...rows.keys()];
  const visits: string[] = [];
  const pages: (string | null)[] = [];
  let active = 0, peak = 0;
  const get: Get = async (url, caller) => {
    expect(caller).toBe(signal);
    const params = url.searchParams;
    if (url.pathname.endsWith("/messages")) {
      const cursor = params.get("pageToken");
      pages.push(cursor);
      expect(params.get("q")).toBe("after:" + (from / 1000 - 1) + " before:" + Math.ceil(until / 1000));
      expect(params.get("fields")).toContain("messages(id)");
      return { messages: (cursor ? ids.slice(6) : ids.slice(0, 7)).map(id => ({ id, threadId: "shared" })),
        ...(!cursor && { nextPageToken: "second" }), resultSizeEstimate: 200 };
    }
    const id = url.pathname.split("/").at(-1)!;
    expect(Object.fromEntries(params)).toEqual({
      format: "metadata", metadataHeaders: "Delivered-To", fields: "id,internalDate,labelIds,payload(headers)",
    });
    visits.push(id);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    const [time, labels] = rows.get(id)!;
    return { id, internalDate: String(time), ...(labels && { labelIds: labels }) };
  };
  const receipts = await googleReads(mail, get).received(from, until, signal);
  expect(receipts.sort((a, b) => a - b)).toEqual([from, from + 1, from + 101, until - 1]);
  expect(pages).toEqual([null, "second"]);
  expect(visits.sort()).toEqual(ids.sort());
  expect(peak).toBeLessThanOrEqual(5);
});

it("accepts a complete empty page but never treats an estimate or a missing lookup as a count", async () => {
  for (const empty of [{}, { messages: [] }]) {
    expect(await googleReads(mail, async () => empty).received(from, until, signal)).toEqual([]);
  }
  for (const page of [{ resultSizeEstimate: 0 }, { resultSizeEstimate: 3 }, { error: {} },
    { messages: null }, { messages: [{ id: "../invalid" }] }, { nextPageToken: "" }]) {
    await expect(googleReads(mail, async () => page).received(from, until, signal)).rejects.toThrow();
  }
  for (const fields of [{ id: "different" }, { internalDate: undefined }, { internalDate: "12.5" },
    { internalDate: "1e10" }, { labelIds: null }, { labelIds: ["", "INBOX"] }, { labelIds: [false] }]) {
    const get = vi.fn<Get>().mockResolvedValueOnce({ messages: [{ id: "one" }] })
      .mockResolvedValueOnce({ id: "one", internalDate: String(from), ...fields });
    await expect(googleReads(mail, get).received(from, until, signal)).rejects.toThrow();
  }
});

it("refuses partial pages, repeated tokens, interrupted reads and calls outside a grant", async () => {
  const get = vi.fn<Get>();
  await expect(googleReads(mail, get).eventStarts("team", from, until, signal)).rejects.toThrow(/denied/);
  await expect(googleReads(calendar, get).received(from, until, signal)).rejects.toThrow(/denied/);
  await expect(googleReads(calendar, get).eventStarts("..", from, until, signal)).rejects.toThrow();
  await expect(googleReads(mail, get).received(until, from, signal)).rejects.toThrow();
  await expect(googleReads(mail, get).received(from, until, AbortSignal.abort())).rejects.toThrow();
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValueOnce({ messages: [{ id: "one" }], nextPageToken: "more" })
    .mockResolvedValueOnce({ id: "one", internalDate: String(from) }).mockRejectedValueOnce(Error("Access revoked"));
  await expect(googleReads(mail, get).received(from, until, signal)).rejects.toThrow("Access revoked");
  get.mockResolvedValueOnce({ messages: [{ id: "one" }, { id: "two" }] })
    .mockResolvedValueOnce({ id: "one", internalDate: String(from) }).mockRejectedValueOnce(Error("Gone"));
  await expect(googleReads(mail, get).received(from, until, signal)).rejects.toThrow("Gone");
  const controller = new AbortController();
  get.mockImplementationOnce(async () => { controller.abort(); return {}; });
  await expect(googleReads(mail, get).received(from, until, controller.signal)).rejects.toThrow();
  get.mockResolvedValue({ messages: [], items: [], nextPageToken: "repeated" });
  await expect(googleReads(mail, get).received(from, until, signal)).rejects.toThrow();
  await expect(googleReads(calendar, get).eventStarts("team", from, until, signal)).rejects.toThrow();
});

function event(id: string, start: object, status = "confirmed") {
  return { id, status, start };
}

it("reads expanded calendar starts, omits overlaps and cancellations, and deduplicates instances across pages", async () => {
  const first = event("series_1", { dateTime: "2027-03-28T00:00:00+01:00" });
  const second = event("series_2", { dateTime: "2027-03-29T00:00:00+02:00" }, "tentative");
  const get = vi.fn<Get>().mockResolvedValueOnce({ nextPageToken: "last", items: [
    event("overlap", { dateTime: new Date(from - 1).toISOString() }), first, { id: "cancelled", status: "cancelled" },
  ] }).mockResolvedValueOnce({ items: [first, second, event("separate", second.start),
    event("all-day", { date: "2027-03-28" }), event("end", { dateTime: new Date(until).toISOString() })] });
  const times = await googleReads(calendar, get).eventStarts("team@example.test", from, until, signal);
  const later = Date.parse("2027-03-28T22:00:00Z");
  expect(times).toEqual([{ id: "series_1", start: from }, { id: "series_2", start: later },
    { id: "separate", start: later }, { id: "all-day", start: "2027-03-28" }]);
  expect(get.mock.calls.map(([url]) => url.searchParams.get("pageToken"))).toEqual([null, "last"]);
  for (const [url] of get.mock.calls) {
    expect(url.pathname).toBe("/calendar/v3/calendars/team%40example.test/events");
    expect(url.searchParams.get("singleEvents")).toBe("true");
    expect(url.searchParams.get("fields")).toBe("nextPageToken,items(id,status,start(date,dateTime))");
    expect(Date.parse(url.searchParams.get("timeMin")!)).toBeLessThan(from);
    expect(Date.parse(url.searchParams.get("timeMax")!)).toBeGreaterThan(until);
  }
});

it("rejects ambiguous calendar starts, conflicting duplicates and incomplete pages", async () => {
  const date = "2027-03-28";
  const dateTime = new Date(from).toISOString();
  for (const page of [{}, { items: null }, { items: [event("id", { date: "2027-02-29" })] },
    { items: [event("id", { date, dateTime })] }, { items: [event("id", { dateTime: "2027-02-29T01:00:00Z" })] },
    { items: [event("id", { dateTime: date + "T01:00:00" })] }, { items: [event("id", { date }, "unknown")] },
    { items: [event("id", { date }), event("id", { dateTime })] }]) {
    await expect(googleReads(calendar, async () => page).eventStarts("team", from, until, signal)).rejects.toThrow();
  }
  expect(await googleReads(calendar, async () => ({ items: [] })).eventStarts("team", from, until, signal)).toEqual([]);
});

it("counts mail delivered to the same account before and after archiving, excluding ordinary sent items", async () => {
  for (const inbox of [true, false]) {
    const get: Get = async url => {
      if (url.pathname.endsWith("/messages")) return { messages: [{ id: "self" }, { id: "outgoing" }] };
      const id = url.pathname.split("/").at(-1)!;
      const self = id === "self";
      return { id, internalDate: String(from), labelIds: self && inbox ? ["SENT", "INBOX"] : ["SENT"],
        payload: { headers: self ? [{ name: "Delivered-To", value: "studio@example.test" }] : [] } };
    };
    expect(await googleReads(mail, get, "studio@example.test").received(from, until, signal)).toEqual([from]);
  }
});

it("excludes sent mail delivered to another mailbox", async () => {
  const reads = googleReads(mail, async url => url.pathname.endsWith("/messages")
    ? { messages: [{ id: "sent" }] }
    : { id: "sent", internalDate: String(from), labelIds: ["SENT"], payload: {
      headers: [{ name: "Delivered-To", value: "elsewhere@example.test" }],
    } }, "studio@example.test");
  expect(await reads.received(from, until, signal)).toEqual([]);
});
