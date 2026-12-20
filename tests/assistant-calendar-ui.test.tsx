// @vitest-environment happy-dom
/* global document, HTMLElement, KeyboardEvent */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.tsx";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";

const root = document.createElement("main");
const health = { protocol: 1, epoch: "service", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;
const through = "2026-12-14T09:00:00.000Z";
const calendar = { resource: "primary" as const, count: 0, through, gap: false };
const show = (snapshot: ViewerSnapshot) => act(async () => {
  if (!root.isConnected) document.body.append(root);
  render(h(Reader, { snapshot }), root);
});
const click = (selector: string) => act(async () => root.querySelector<HTMLElement>(selector)!.click());
const open = () => click('[aria-controls="schedule"]');
const panel = () => root.querySelector("aside")!;

afterEach(() => {
  render(null, root);
  root.remove();
  vi.useRealTimers();
});

it("reports an interrupted calendar separately from a complete mailbox and an empty agenda", async () => {
  const view = (gap: boolean) => ({
    health, items: [], agenda: [], coverage: [
      { resource: "mailbox" as const, gap: false, count: 2, through }, { ...calendar, gap },
    ],
  });
  await show(view(true));
  expect(root.querySelector(".brief .monitor")?.textContent).toContain("Calendar is incomplete");
  await click('[aria-label="Inbox"]');
  expect(root.querySelector(".flow:not([hidden]) .monitor")?.textContent).toContain("Calendar is incomplete");
  await open();
  expect(panel().querySelector("[role=status]")?.textContent).toContain("Calendar is incomplete");
  expect(panel().textContent).toContain("Check the original calendar");
  expect(panel().textContent).not.toContain("No upcoming");
  await show(view(false));
  expect(panel().textContent).toContain("No upcoming");
  expect(panel().textContent).not.toContain("incomplete");
});

const event = {
  reference: "opaque-a", title: "Check the kiln", start: "2026-12-17T09:00:00.000Z",
  end: "2026-12-17T09:45:00.000Z", timeZone: "Europe/Amsterdam" as const, allDay: false,
};
const input = { health, items: [], coverage: [{ ...calendar, count: 4 }] };
const recurring = { ...event, series: "opaque-cycle" };
const dayOff = { ...event, reference: "opaque-d", start: "2026-12-16", end: "2026-12-18", title: "Winter break", allDay: true };

it("groups upcoming items by Amsterdam day, keeps only the next instance per series and preserves the filter", async () => {
  vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(new Date(through));
  const agenda = [
    { ...recurring, reference: "opaque-late", title: "Next firing", start: "2026-12-24T11:00:00.000Z", end: "2026-12-24T12:00:00.000Z" },
    { ...event, reference: "opaque-last", title: "Closed", start: "2026-12-14T08:30:00.000Z", end: through },
    recurring, dayOff,
  ];
  await show({ ...input, agenda });
  await open();
  const list = () => [...panel().querySelectorAll(".line")].map(row => row.textContent);
  expect(list()).toEqual([expect.stringContaining("Winter break"), expect.stringContaining("Check the kiln")]);
  expect(list()[0]).toContain("All day");
  expect(list()[0]).toContain("17 Dec");
  expect(list()[1]).toContain("10:00");
  expect(panel().textContent).not.toContain("opaque-");
  await click(".filters button:nth-child(2)");
  expect(list()).toEqual([expect.stringContaining("Check the kiln")]);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.activeElement?.getAttribute("aria-controls")).toBe("schedule");
  await open();
  expect(panel().querySelector(".filters [aria-pressed=true]")?.textContent).toBe("Recurring");
  await show({ ...input, agenda: [dayOff] });
  expect(list()).toEqual([]);
  expect(panel().textContent).not.toContain("Check the kiln");
});

it("removes all dated entries on coverage loss and restores dated source evidence for an event", async () => {
  vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(new Date(through));
  const item = { id: "proposal", revision: 1, title: "Open the workshop", note: "Check the key.", text: event.title,
    provenance: { resource: calendar.resource, reference: event.reference, observed: through, revision: "v2",
      timeZone: event.timeZone, start: event.start, end: event.end, allDay: false } };
  await show({ ...input, agenda: [event], items: [item] });
  await click(".brief-route button");
  expect(root.querySelector(".source-label")?.textContent).toContain("Primary calendar");
  expect(root.querySelector(".reading")?.textContent).toContain("10:00");
  await open();
  expect(panel().textContent).toContain(event.title);
  await show({ health, items: [], coverage: [{ ...calendar, gap: true }], agenda: [event] });
  expect(root.textContent).not.toContain(event.title);
  expect(panel().textContent).toContain("Calendar is incomplete");
});

it("keeps a moved occurrence's original time in its evidence and shows a single active destination", async () => {
  const item = { id: "change", revision: 1, title: "Check the change", note: "The visit moved.", text: event.title,
    provenance: { resource: calendar.resource, reference: event.reference, observed: through, revision: "v2",
      timeZone: event.timeZone, start: event.start, end: event.end, allDay: false,
      series: "opaque", original: "2026-12-17T07:00:00.000Z" } };
  await show({ ...input, agenda: [event], items: [item] });
  await click(".brief-route button");
  expect(root.querySelector(".reading")?.textContent).toContain("Originally");
  expect(root.querySelector(".reading")?.textContent).toContain("08:00");
  expect(root.querySelector(".reading")?.textContent).toContain("10:00");
  await open();
  expect(root.querySelectorAll('nav :is([aria-pressed="true"], [aria-expanded="true"])')).toHaveLength(1);
  await open();
  expect(root.querySelector('nav [aria-pressed="true"]')?.getAttribute("aria-label")).toBe("Inbox");
});
