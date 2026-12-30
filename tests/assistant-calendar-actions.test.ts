import { expect, it, vi } from "vitest";
import { googleActions } from "../src/assistant/personal/google-actions.ts";
import type { GoogleSource } from "../src/connectors/google/index.ts";

it("previews the complete calendar change with participants and notification behavior", async () => {
  const source = {
    providerId: "google-calendar", subject: "subject", email: "me@example.test", grant: "read",
    calendars: [{ id: "shared@example.test", label: "Team calendar", primary: false, writable: true }],
    reads: { calendars: vi.fn(async () => [{ id: "shared@example.test", label: "Team calendar", primary: false, writable: true }]),
      event: vi.fn(async () => ({ title: "Planning", from: "2027-03-28T00:30:00Z",
      until: "2027-03-28T01:00:00Z", version: "v1", startTimeZone: "America/New_York",
      endTimeZone: "Europe/Amsterdam", attendees: ["alex@example.test"], attendeesOmitted: false, writable: true })),
      events: vi.fn(async (_id: string, _from: string, _until: string, _query: undefined, page: string | undefined) => {
        if (page) return { timeZone: "Europe/Amsterdam", events: [{ id: "holiday", summary: "Holiday",
          start: { date: "2027-03-28" }, end: { date: "2027-03-29" } }] };
        return { timeZone: "Europe/Amsterdam", nextPageToken: "next", events: [{ id: "other", summary: "Another meeting",
          start: { dateTime: "2027-03-28T01:40:00Z" }, end: { dateTime: "2027-03-28T01:50:00Z" } }] };
      }) },
  } as unknown as GoogleSource;
  const eventGrant = { id: "calendar-write", expiresAt: Date.now() + 60_000, kind: "event" as const,
    account: source.email, access: source.grant!, calendarId: "shared@example.test" };
  const provider = {
    mode: "disposable" as const,
    grant: vi.fn(async () => eventGrant), apply: vi.fn(async () => {}), readBack: vi.fn(async () => undefined),
  };
  let preview: unknown;
  const action = googleActions(provider).tools([source], value => { preview = value; return undefined; })
    .find(value => value.name === "propose_event_move")!;

  await action.execute({ calendar: "shared@example.test", event: "event-1",
    start: "2027-03-28T03:30:00+02:00", end: "2027-03-28T04:00:00+02:00" }, AbortSignal.timeout(1000));

  expect(preview).toMatchObject({ allowed: true, change: {
    kind: "event", account: "me@example.test", calendar: "Team calendar", event: "event-1", title: "Planning",
    from: "2027-03-28T00:30:00Z", until: "2027-03-28T01:00:00Z",
    start: "2027-03-28T03:30:00+02:00", end: "2027-03-28T04:00:00+02:00",
    startTimeZone: "America/New_York", endTimeZone: "Europe/Amsterdam", attendees: ["alex@example.test"], notification: "all",
    conflicts: [{ title: "Another meeting", from: "2027-03-28T01:40:00Z", until: "2027-03-28T01:50:00Z" },
      { title: "Holiday", from: "2027-03-28", until: "2027-03-29" }],
  } });
});

it("uses a fresh event version, writes once, and leaves uncertain outcomes unresolved", async () => {
  const calendarId = "team+events#1@group.calendar.google.com";
  let current = { title: "Planning", from: "2027-03-28T00:30:00Z", until: "2027-03-28T01:00:00Z",
    version: "v1", startTimeZone: "America/New_York", endTimeZone: "Europe/Amsterdam", attendees: [] as string[],
    attendeesOmitted: false, writable: true,
    allDay: false, recurring: false };
  let sent: { url: string; init: RequestInit | undefined } | undefined;
  const request = vi.fn(async (url: string, _signal: AbortSignal, init?: RequestInit) => {
    sent = { url, init };
    throw Error("result lost after Google accepted the update");
  });
  const source = { providerId: "google-calendar", subject: "subject", email: "me@example.test", grant: "read",
    calendars: [{ id: calendarId, label: "Team calendar", primary: false, writable: true }],
    reads: { calendars: vi.fn(async () => [{ id: calendarId, label: "Team calendar", primary: false, writable: true }]),
      event: vi.fn(async () => current), events: vi.fn(async () => ({ events: [] })) } } as unknown as GoogleSource;
  const google = { calendarMoveAccess: async () => ({ id: "move-grant", expiresAt: Date.now() + 60_000, request }),
    sources: async () => [source] };
  const actions = googleActions(undefined, google as never);
  let preview: Parameters<Parameters<typeof actions.tools>[1]>[0] | undefined;
  const tool = actions.tools([source], value => { preview = value; return undefined; }).find(value => value.name === "propose_event_move")!;
  await tool.execute({ calendar: calendarId, event: "event-1",
    start: "2027-03-28T03:30:00+02:00", end: "2027-03-28T04:00:00+02:00" }, AbortSignal.timeout(1000));
  const saved: object[] = [];
  expect(preview).toBeDefined();
  expect(await actions.execute(preview as never, () => true, async receipt => { saved.push(receipt); return true; })).toBe(true);
  expect(saved).toMatchObject([{ state: "unverified", move: { calendarId, event: "event-1" } }]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(sent?.url).toContain("team%2Bevents%231%40group.calendar.google.com");
  expect(sent?.init?.headers).toMatchObject({ "If-Match": "v1" });
  expect(new URL(sent!.url).searchParams.get("sendUpdates")).toBe("none");
  expect(await actions.execute(preview as never, () => true, async () => true)).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  current = { ...current, from: "2027-03-28T01:30:00Z", until: "2027-03-28T02:00:00Z" };
});

it("rejects local wall times without an offset and reconciles a matching move after restart", async () => {
  const source = { providerId: "google-calendar", subject: "subject", email: "me@example.test", grant: "read",
    calendars: [{ id: "shared@example.test", label: "Team calendar", primary: false }],
    reads: { calendars: async () => [{ id: "shared@example.test", label: "Team calendar", primary: false, writable: true }],
      event: vi.fn(async () => ({ title: "Planning", from: "2027-10-31T00:15:00Z", until: "2027-10-31T00:30:00Z",
        version: "v1", timeZone: "Europe/Amsterdam", attendees: [], writable: true, allDay: false, recurring: false })),
      events: async () => ({ events: [] }) } } as unknown as GoogleSource;
  const actions = googleActions(undefined, { sources: async () => [source] } as never);
  const tool = actions.tools([source], () => undefined).find(value => value.name === "propose_event_move")!;
  await expect(tool.execute({ calendar: "shared@example.test", event: "event-1",
    start: "2027-10-31T02:15:00", end: "2027-10-31T02:30:00" }, AbortSignal.timeout(1000))).rejects.toThrow();
  const receipt = { kind: "event" as const, state: "unverified" as const, at: 1,
    move: { intent: "intent", account: source.email, calendarId: "shared@example.test", event: "event-1",
      start: "2027-10-31T01:15:00+01:00", end: "2027-10-31T01:30:00+01:00", version: "v1" } };
  expect(await actions.reconcile(receipt, ["read"])).toBe(true);
});

it("records a stale preview without dispatching after a competing edit", async () => {
  const current = { title: "Planning", from: "2027-03-28T00:30:00Z", until: "2027-03-28T01:00:00Z",
    version: "v1", timeZone: "Europe/Amsterdam", attendees: [] as string[], writable: true,
    allDay: false, recurring: false };
  const source = { providerId: "google-calendar", subject: "subject", email: "me@example.test", grant: "read",
    calendars: [{ id: "shared@example.test", label: "Team calendar", primary: false }],
    reads: { calendars: async () => [{ id: "shared@example.test", label: "Team calendar", primary: false, writable: true }],
      event: vi.fn(async () => current), events: async () => ({ events: [] }) } } as unknown as GoogleSource;
  const request = vi.fn();
  const google = { calendarMoveAccess: async () => ({ id: "move-grant", expiresAt: Date.now() + 60_000, request }) };
  const actions = googleActions(undefined, google as never);
  let preview: Parameters<Parameters<typeof actions.tools>[1]>[0] | undefined;
  const tool = actions.tools([source], value => { preview = value; return undefined; }).find(value => value.name === "propose_event_move")!;
  await tool.execute({ calendar: "shared@example.test", event: "event-1",
    start: "2027-03-28T03:30:00+02:00", end: "2027-03-28T04:00:00+02:00" }, AbortSignal.timeout(1000));
  current.version = "v2";
  const saved: object[] = [];
  await actions.execute(preview as never, () => true, async receipt => { saved.push(receipt); return true; });
  expect(saved).toMatchObject([{ state: "stale" }]);
  expect(request).not.toHaveBeenCalled();
});

it("invalidates a preview when a new conflicting event appears before confirmation", async () => {
  let busy = false;
  const source = { providerId: "google-calendar", subject: "subject", email: "me@example.test", grant: "read",
    calendars: [{ id: "shared@example.test", label: "Team calendar", primary: false }],
    reads: { calendars: async () => [{ id: "shared@example.test", label: "Team calendar", primary: false, writable: true }],
      event: async () => ({ title: "Planning", from: "2027-03-28T00:30:00Z", until: "2027-03-28T01:00:00Z",
        version: "v1", timeZone: "Europe/Amsterdam", attendees: [], writable: true, allDay: false, recurring: false }),
      events: async () => ({ timeZone: "Europe/Amsterdam", events: busy ? [{ id: "new", summary: "New conflict",
        start: { dateTime: "2027-03-28T01:40:00Z" }, end: { dateTime: "2027-03-28T01:50:00Z" } }] : [] }) } } as unknown as GoogleSource;
  const request = vi.fn();
  const actions = googleActions(undefined, { calendarMoveAccess: async () => ({ id: "write", expiresAt: Date.now() + 60_000, request }) } as never);
  let preview: Parameters<Parameters<typeof actions.tools>[1]>[0] | undefined;
  const tool = actions.tools([source], value => { preview = value; return undefined; }).find(value => value.name === "propose_event_move")!;
  await tool.execute({ calendar: "shared@example.test", event: "event-1",
    start: "2027-03-28T03:30:00+02:00", end: "2027-03-28T04:00:00+02:00" }, AbortSignal.timeout(1000));
  busy = true;
  const saved: object[] = [];
  await actions.execute(preview as never, () => true, async receipt => { saved.push(receipt); return true; });
  expect(saved).toMatchObject([{ state: "stale" }]);
  expect(request).not.toHaveBeenCalled();
});

it("marks a conditional HTTP 412 as stale after one rejected write", async () => {
  const source = { providerId: "google-calendar", subject: "subject", email: "me@example.test", grant: "read",
    calendars: [{ id: "shared@example.test", label: "Team calendar", primary: false }],
    reads: { calendars: async () => [{ id: "shared@example.test", label: "Team calendar", primary: false, writable: true }],
      event: async () => ({ title: "Planning", from: "2027-03-28T00:30:00Z", until: "2027-03-28T01:00:00Z",
        version: "v1", startTimeZone: "Europe/Amsterdam", endTimeZone: "Europe/Amsterdam", attendees: [],
        attendeesOmitted: false, writable: true, allDay: false, recurring: false }),
      events: async () => ({ events: [] }) } } as unknown as GoogleSource;
  const request = vi.fn(async () => { throw Object.assign(Error("Conflict"), { rejected: true, status: 412 }); });
  const actions = googleActions(undefined, { calendarMoveAccess: async () => ({ id: "move-grant",
    expiresAt: Date.now() + 60_000, request }) } as never);
  let preview: Parameters<Parameters<typeof actions.tools>[1]>[0] | undefined;
  const tool = actions.tools([source], value => { preview = value; return undefined; }).find(value => value.name === "propose_event_move")!;
  await tool.execute({ calendar: "shared@example.test", event: "event-1",
    start: "2027-03-28T03:30:00+02:00", end: "2027-03-28T04:00:00+02:00" }, AbortSignal.timeout(1000));
  const saved: object[] = [];
  await actions.execute(preview as never, () => true, async receipt => { saved.push(receipt); return true; });
  expect(saved).toMatchObject([{ state: "unverified" }, { state: "stale" }]);
  expect(request).toHaveBeenCalledTimes(1);
});

it("explains a deleted event before preparing a move", async () => {
  const source = { providerId: "google-calendar", subject: "subject", email: "me@example.test", grant: "read",
    calendars: [{ id: "shared@example.test", label: "Team calendar", primary: false }],
    reads: { calendars: async () => [{ id: "shared@example.test", label: "Team calendar", primary: false, writable: true }],
      event: async () => { throw Object.assign(Error("Missing"), { status: 404 }); } } } as unknown as GoogleSource;
  const action = googleActions({ mode: "disposable", grant: async () => undefined, apply: async () => {},
    readBack: async () => undefined }).tools([source], () => undefined).find(value => value.name === "propose_event_move")!;
  await expect(action.execute({ calendar: "shared@example.test", event: "event-1",
    start: "2027-03-28T03:30:00+02:00", end: "2027-03-28T04:00:00+02:00" }, AbortSignal.timeout(1000)))
    .rejects.toThrow("This event was deleted.");
});

it.each([
  ["all-day", { allDay: true, recurring: false, writable: true }, /All-day/],
  ["recurring", { allDay: false, recurring: true, writable: true }, /Recurring/],
  ["read-only calendar", { allDay: false, recurring: false, writable: false }, /read-only/],
  ["incomplete participant list", { allDay: false, recurring: false, writable: true, attendeesOmitted: true }, /full participant list/],
])("rejects %s events before offering a move", async (_label, flags, reason) => {
  const source = { providerId: "google-calendar", subject: "subject", email: "me@example.test", grant: "read",
    calendars: [{ id: "shared@example.test", label: "Team calendar", primary: false, writable: flags.writable }],
    reads: { calendars: async () => [{ id: "shared@example.test", label: "Team calendar", primary: false, writable: flags.writable }],
      event: async () => ({ title: "Planning", from: "2027-03-28T00:30:00Z", until: "2027-03-28T01:00:00Z",
      version: "v1", timeZone: "Europe/Amsterdam", attendees: [], ...flags }) } } as unknown as GoogleSource;
  const action = googleActions({ mode: "disposable", grant: async () => undefined, apply: async () => {},
    readBack: async () => undefined }).tools([source], () => undefined).find(value => value.name === "propose_event_move")!;
  await expect(action.execute({ calendar: "shared@example.test", event: "event-1",
    start: "2027-03-28T03:30:00+02:00", end: "2027-03-28T04:00:00+02:00" }, AbortSignal.timeout(1000))).rejects.toThrow(reason);
});
