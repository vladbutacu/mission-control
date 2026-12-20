import { expect, it, vi } from "vitest";
import type { GoogleSource } from "../src/connectors/google/index.ts";
import { googleReads } from "../src/connectors/google/reads.ts";
import { activityTurn } from "../src/assistant/personal/activity.ts";

const zone = "Europe/Amsterdam";
const now = Date.parse("2026-03-29T11:00:00Z");
const signal = new AbortController().signal;

function mailbox(email = "studio@example.test", instants: number[] = []) {
  const reads = googleReads({ gmail: true, calendar: false }, async () => { throw Error("Unexpected read"); });
  const received = vi.fn(async () => instants);
  return { providerId: "gmail", subject: email, email, grant: "one", calendars: [], reads: { ...reads, received } } satisfies GoogleSource;
}

it("groups individual receipts by local day from Monday through the unfinished spring-forward Sunday", async () => {
  const mail = mailbox(undefined, ["2026-03-22T23:00:00Z", "2026-03-23T22:59:59Z", "2026-03-23T23:00:00Z",
    "2026-03-29T00:50:00Z", "2026-03-29T01:10:00Z"].map(Date.parse));
  const turn = activityTurn([mail], zone, now);
  const result = await turn.tools[0]!.execute({ source: "gmail" }, signal);
  const { resultRef, ...data } = result as Record<string, unknown>;
  expect(mail.reads.received).toHaveBeenCalledWith(Date.parse("2026-03-22T23:00:00Z"), now, signal);
  expect(data).toMatchObject({
    source: "gmail", unit: "messages", timeZone: zone, from: "2026-03-23", through: "2026-03-29",
    asOf: new Date(now).toISOString(), provenance: [{ account: mail.email }],
    days: [2, 1, 0, 0, 0, 0, 2].map((value, i) => ({
      date: "2026-03-" + (23 + i), value, coverage: i === 6 ? "partial" : "complete",
    })),
  });
  expect(typeof resultRef).toBe("string");
  expect(turn.resolve(String(resultRef))).toEqual(data);
  expect(activityTurn([mail], zone, now).resolve(String(resultRef))).toBeUndefined();
});

it("combines enabled mailboxes by default and respects an explicit choice", async () => {
  const wednesday = Date.parse("2026-03-25T13:15:00Z");
  const one = mailbox("one@example.test", [wednesday - 5]);
  const two = mailbox("two@example.test", [wednesday - 5, wednesday - 10]);
  const turn = activityTurn([one, two], zone, wednesday);
  const count = (args = {}) => turn.tools[0]!.execute({ source: "gmail", ...args }, signal);
  expect(await count({ account: "other@example.test" })).not.toHaveProperty("resultRef");
  expect(one.reads.received).not.toHaveBeenCalled();
  expect(two.reads.received).not.toHaveBeenCalled();
  expect(await count({ account: two.email })).toMatchObject({ provenance: [{ account: two.email }],
    days: [{ value: 0 }, { value: 0 }, { date: "2026-03-25", coverage: "partial", value: 2 }] });
  expect(one.reads.received).not.toHaveBeenCalled();
  expect(await count()).toMatchObject({ provenance: [{ account: one.email }, { account: two.email }],
    days: [{ value: 0 }, { value: 0 }, { value: 3 }] });
  expect(await count({ account: "all", through: "2026-03-29", from: "2026-03-25" }))
    .toMatchObject({ through: "2026-03-25", days: [{ coverage: "partial", value: 3 }] });
  expect(activityTurn([], zone, now).tools).toHaveLength(0);
});

it("uses the chosen shared calendar and counts both occurrences of a repeated hour, plus all-day starts", async () => {
  const reads = googleReads({ gmail: false, calendar: true }, async () => { throw Error("Unexpected read"); });
  const eventStarts = vi.fn(async () => ["2026-10-23", "2026-10-25", "2026-10-26",
    Date.parse("2026-10-25T00:30:00Z"), Date.parse("2026-10-25T01:30:00Z")].map((start, i) => ({ id: String(i), start })));
  const calendars = ["other", "work"].map(id => ({ id, label: id, primary: id === "work" }));
  const calendar = { ...mailbox(), providerId: "google-calendar" as const, calendars, reads: { ...reads, eventStarts } };
  const turn = activityTurn([calendar], zone, Date.parse("2026-10-26T12:00:00Z"));
  const count = (args = {}) => turn.tools[0]!.execute({ source: "google-calendar",
    from: "2026-10-24", through: "2026-10-25", ...args }, signal);
  expect(await count({ calendar: "unshared" })).not.toHaveProperty("resultRef");
  expect(eventStarts).not.toHaveBeenCalled();
  expect(await count({ calendar: "work" })).toMatchObject({ unit: "events", provenance: [{ account: calendar.email, calendar: "work" }],
    days: [{ value: 0, coverage: "complete" }, { value: 3, coverage: "complete" }] });
  expect(eventStarts).toHaveBeenCalledTimes(1);
  expect(eventStarts).toHaveBeenCalledWith("work", Date.parse("2026-10-23T22:00Z"), Date.parse("2026-10-25T23:00Z"), signal);
  expect(await count()).toMatchObject({ days: [{ value: 0 }, { value: 6 }] });
});

it("keeps an unfinished day distinct from zero and never certifies a failed, interrupted or revoked read", async () => {
  const mail = mailbox();
  const turn = activityTurn([mail], zone, now);
  const count = (caller = signal) => turn.tools[0]!.execute({ source: "gmail", from: "2026-03-29" }, caller);
  expect(await count()).toMatchObject({ days: [{ value: null, coverage: "partial" }] });
  mail.reads.received.mockRejectedValueOnce(Error("Revoked"));
  const failed = await count();
  expect(failed).toMatchObject({ coverage: "unavailable" });
  expect(failed).not.toHaveProperty("resultRef");
  expect(failed).not.toHaveProperty("days");
  const stop = new AbortController();
  mail.reads.received.mockImplementationOnce(async () => { stop.abort(); return [now - 100]; });
  await expect(count(stop.signal)).rejects.toMatchObject({ name: "AbortError" });
});

it("combines grants with different visibility and counts shared events only once", async () => {
  function account(name: string) {
    const calendars = [name, "shared"].map(id => ({ id, label: id, primary: id === name }));
    const eventStarts = vi.fn(async (id: string) => {
      const common = { id: "common", start: now - 1000 };
      return id === "shared" && name === "two" ? [common, { ...common, id: "additional" }] : [common];
    });
    const original = mailbox(name + "@example.test");
    return { ...original, providerId: "google-calendar" as const, calendars, reads: { ...original.reads, eventStarts } };
  }
  const sources = [account("one"), account("two")];
  const turn = activityTurn(sources, zone, now);
  const result = await turn.tools[0]!.execute({ source: "google-calendar", calendar: "all", account: "all",
    from: "2026-03-29" }, signal);
  expect(result).toMatchObject({ days: [{ value: 4 }], provenance: sources.flatMap(s =>
    s.calendars.map(c => ({ account: s.email, calendar: c.id }))) });
  expect(sources.flatMap(s => s.reads.eventStarts.mock.calls)).toHaveLength(4);
  sources[1]!.reads.eventStarts.mockRejectedValueOnce(Error("offline"));
  const subset = await turn.tools[0]!.execute({ source: "google-calendar", calendar: "shared", from: "2026-03-29" }, signal);
  expect(subset).toMatchObject({ coverage: "partial", days: [{ value: 1 }],
    unavailable: [{ account: sources[1]!.email, calendar: "shared" }] });
  expect(subset).not.toHaveProperty("resultRef");
});

it("asks to split an oversized daily series into years before reading any mail", async () => {
  const box = mailbox();
  const turn = activityTurn([box], zone, now);
  const result = await turn.tools[0]!.execute({ source: "gmail", from: "2020-01-01" }, signal);
  expect(result).toHaveProperty("error");
  expect(result).not.toHaveProperty("resultRef");
  expect(box.reads.received).not.toHaveBeenCalled();
});

it("accepts a leap year of daily values and requests a split before querying a longer range", async () => {
  const box = mailbox();
  const turn = activityTurn([box], zone, now);
  const count = (through: string) => turn.tools[0]!.execute({ source: "gmail", from: "2024-01-01", through }, signal);
  expect(await count("2025-01-01")).toHaveProperty("error");
  expect(box.reads.received).not.toHaveBeenCalled();
  expect(await count("2024-12-31")).toHaveProperty("days.length", 366);
});

it("returns only the accessible subset without certifying a partial total", async () => {
  const missing = mailbox("missing@example.test");
  missing.reads.received.mockRejectedValueOnce(Error("offline"));
  const available = mailbox("available@example.test", [now - 1000]);
  const turn = activityTurn([missing, available], zone, now);
  const response = await turn.tools[0]!.execute({ source: "gmail", from: "2026-03-28" }, signal);
  expect(response).toMatchObject({ coverage: "partial", unavailable: [{ account: missing.email }],
    provenance: [{ account: available.email }], days: [{ coverage: "partial", value: null }, { coverage: "partial", value: 1 }] });
  expect(response).not.toHaveProperty("resultRef");
  expect(turn.used()).toBe(true);
});
