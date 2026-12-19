import { useEffect, useState } from "preact/hooks";
import type { AgendaEntry, Provenance } from "../../../../assistant/service/google-batch.ts";
import type { ViewerSnapshot } from "../../../../assistant/service/protocol.ts";
import { calendarStatus, SourceTime } from "./source-status.js";

const zone = "Europe/Amsterdam";
const day = new Intl.DateTimeFormat("sv-SE", { timeZone: zone });
const date = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const hour = { hour: "2-digit", minute: "2-digit", timeZone: zone } as const;
const time = new Intl.DateTimeFormat("en-GB", hour);
const offset = new Intl.DateTimeFormat("en-GB", { ...hour, timeZoneName: "short" });
const filters = ["Upcoming", "Recurring", "Paused"] as const;
type Filter = typeof filters[number];

export function calendarName(resource: string) {
  return resource === "family" ? "Family calendar" : "Primary calendar";
}

function shift(value: string, days: number) {
  const result = new Date(value + "T00:00:00Z");
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

function duration(start: string, end: string, allDay: boolean) {
  if (allDay) {
    // Calendar end dates are exclusive, even across a daylight saving transition.
    const last = shift(end, -1);
    return start === last ? "All day" : "Through " + date.format(new Date(last));
  }
  const finish = new Date(end);
  const until = day.format(finish) === day.format(new Date(start)) ? "" : date.format(new Date(day.format(finish))) + ", ";
  return "Ends " + until + offset.format(finish);
}

function label(value: string, allDay: boolean) {
  const start = new Date(value);
  return allDay ? date.format(start) : date.format(new Date(day.format(start))) + ", " + offset.format(start);
}

export function EventTime({ event, detail = false }: {
  event: Pick<Provenance, "start" | "end" | "original" | "allDay">; detail?: boolean;
}) {
  const { start, end, allDay } = event;
  if (!start || !end || allDay === undefined) return null;
  return <>
    <small><time dateTime={start}>{label(start, allDay)}</time> · {duration(start, end, allDay)}</small>
    {detail && event.original && <small>Originally <time dateTime={event.original}>{label(event.original, allDay)}</time></small>}
  </>;
}

function upcoming(entries: AgendaEntry[], filter: Filter, now: number) {
  const today = day.format(now);
  const limit = shift(today, 30);
  const groups = new Map<string, AgendaEntry[]>();
  const series = new Set<string>();
  const rows = entries.flatMap(row => {
    if (filter === "Recurring" && !row.series) return [];
    if (row.allDay ? row.end <= today : Date.parse(row.end) <= now) return [];
    const key = row.allDay ? row.start : day.format(new Date(row.start));
    return key < limit ? [{ key, row }] : [];
  });
  rows.sort((a, b) => a.key.localeCompare(b.key) || a.row.start.localeCompare(b.row.start));
  for (const { key, row } of rows) {
    if (row.series && series.has(row.series)) continue;
    if (row.series) series.add(row.series);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups];
}

export function Agenda({ snapshot, open }: { snapshot: ViewerSnapshot; open: boolean }) {
  const [filter, select] = useState<Filter>("Upcoming");
  const [now, update] = useState(Date.now);
  const calendar = calendarStatus(snapshot);
  const paused = snapshot.sources?.some(row => row.state === "paused" && row.google?.calendar);
  const lost = snapshot.sources?.some(row => row.google?.reauthorize);
  useEffect(() => {
    if (!open || !calendar) return;
    update(Date.now());
    const timer = setInterval(() => update(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [open, calendar]);
  if (!calendar) return <p role="status">{paused ? "Calendar checks are paused." :
    lost ? "Simulated Google access ended. Reconnect in Chat under Manage sources." :
      "No calendar connected. Check your calendar for upcoming events."}</p>;
  if (calendar.gap) return <div role="status"><b>Calendar is incomplete</b>
    {calendar.through && <p>Check the original calendar until the next complete sync.</p>}
    <small>{calendar.through ? <>Last complete sync · <SourceTime value={calendar.through} /></> :
      "Waiting for the first complete sync."}</small></div>;
  const groups = filter === "Paused" ? [] : upcoming(snapshot.agenda ?? [], filter, now);
  return <>
    <div class="filters">{filters.map(name => <button key={name}
      aria-pressed={name === filter} onClick={() => select(name)}>{name}</button>)}</div>
    <small>{calendarName(calendar.resource)} · Read-only</small>
    <small>{zone} · Sample data</small>
    {groups.map(([key, events]) => <section key={key} class="calendar-day">
      <h3>{date.format(new Date(key))}</h3>
      {events.map(row => <div key={row.reference} class="line">
        <time dateTime={row.start}>{row.allDay ? "All day" : time.format(new Date(row.start))}</time>
        <span>{row.title}<small>{row.allDay && row.end === shift(row.start, 1) ? "" :
          duration(row.start, row.end, row.allDay) + " · "}{row.series ? "Recurring" : "Once"}</small></span>
      </div>)}
    </section>)}
    {!groups.length && <p role="status">{filter === "Paused" ? "No paused activities." :
      filter === "Recurring" ? "No recurring events in the next 30 days." : "No upcoming events in the next 30 days."}</p>}
  </>;
}
