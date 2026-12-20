import { localInstant } from "../../../../core/time/local-instant.ts";
import { localTimeOptions } from "../../../../core/time/recurrence.ts";

export function wallClock(due: number, timeZone: string) {
  const local = localInstant(new Date(due).toISOString(), timeZone);
  return { date: local.slice(0, 10), time: local.slice(11, 16), timeZone };
}

export function ScheduleTime({ due, timeZone, profileZone, compact }: { compact?: boolean; due: number; timeZone: string; profileZone: string }) {
  const { date, time } = wallClock(due, timeZone);
  const today = wallClock(Date.now(), timeZone).date;
  const tomorrow = new Date(Date.parse(today) + 86400000).toISOString().slice(0, 10);
  const day = date === today ? "Today" : date === tomorrow ? "Tomorrow" :
    new Intl.DateTimeFormat(undefined, { timeZone, month: "short", day: "numeric",
      ...(date.slice(0, 4) !== today.slice(0, 4) && { year: "numeric" }) }).format(due);
  const repeated = localTimeOptions(date, time, timeZone).length > 1;
  const clock = new Intl.DateTimeFormat(undefined, { timeZone, hour: "numeric", minute: "2-digit",
    ...(repeated && { timeZoneName: "shortOffset" }) }).format(due);
  const zone = timeZone !== profileZone || timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (compact && !zone && !repeated && date === today) return <time dateTime={new Date(due).toISOString()}>{time}</time>;
  return <time dateTime={new Date(due).toISOString()} title={timeZone}>{day}, {clock}{zone && " · " + timeZone}</time>;
}
