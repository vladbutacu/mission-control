import { requireValid } from "../../memory/engine.ts";
import type { Observation, Page } from "./google-batch.ts";

export type CalendarEvent = {
  title: string; start: string; end: string; allDay: boolean; timeZone: "Europe/Amsterdam";
  series?: string; original?: string;
};
export type AgendaEntry = Omit<CalendarEvent, "original"> & { reference: string };

export function simulatedCalendar(resource: "primary" | "family") {
  return {
    limit: 25,
    fields: ["calendar"],
    manifest: { id: "calendar", version: 1, mode: "changes", kinds: ["occurrence"],
      capabilities: ["read", "calendar.events.readonly"] } as const,
    bind(frame: Page) { requireValid(frame.calendar === resource); },
  };
}

export function calendarTime(value: string, allDay: boolean) {
  requireValid(typeof value === "string" && (allDay ? /^\d{4}-\d{2}-\d{2}$/.test(value) : value.length === 24));
  const iso = allDay ? value + "T00:00:00.000Z" : value;
  requireValid(new Date(iso).toISOString() === iso);
}

export function instance(item: Observation) {
  if (item.kind !== "occurrence" || item.change === "delete") return;
  return item.payload.series ? JSON.stringify([item.payload.series, item.payload.original]) : "single";
}

export function calendarOrder(records: { item: Observation; instance?: string }[], staged: Observation[]) {
  const identities = new Map<string,string>();
  const owners = new Map<string,string>();
  function bind(id: string, key?: string) {
    if (!key) return;
    requireValid(!identities.has(id) || identities.get(id) === key);
    identities.set(id, key);
    if (key === "single") return;
    requireValid(!owners.has(key) || owners.get(key) === id);
    owners.set(key, id);
  }
  for (const row of records) bind(row.item.id, row.instance);
  for (const item of staged) bind(item.id, instance(item));
  return staged.sort((a,b) => a.observed.localeCompare(b.observed));
}
