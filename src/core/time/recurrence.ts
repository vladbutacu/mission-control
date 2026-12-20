import { localInstant } from "./local-instant.ts";

export type Recurrence =
  | { kind: "local"; days: "daily" | "weekdays"; time: string; zone: string }
  | { kind: "interval"; intervalMs: number };

function clockCandidates(day: number, wall: string, zone: string) {
  const noon = day + 43_200_000;
  const offsets = new Set([-1, 0, 1].map(delta =>
    localInstant(new Date(noon + delta * 86_400_000).toISOString(), zone).slice(23)));
  return [...offsets].map(offset => Date.parse(wall + ":00" + offset)).sort((a, b) => a - b);
}

export function localTimeOptions(date: string, time: string, zone: string): number[] {
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return [];
  const day = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(day) || !new Date(day).toISOString().startsWith(date)) return [];
  const wall = date + "T" + time;
  return clockCandidates(day, wall, zone).filter(ms => localInstant(new Date(ms).toISOString(), zone).startsWith(wall));
}

function localRun(date: Date, wall: string, zone: string) {
  const local = (ms: number) => localInstant(new Date(ms).toISOString(), zone);
  const candidates = clockCandidates(date.getTime(), wall, zone);
  // Choose the earlier repeated hour. In a gap the two offsets bracket the first valid minute.
  const exact = candidates.find(ms => local(ms).startsWith(wall));
  if (exact !== undefined) return exact;
  for (let ms = Math.min(...candidates); ms <= Math.max(...candidates); ms += 60_000) {
    const clock = local(ms);
    if (clock >= wall && clock.startsWith(wall.slice(0, 10))) return ms;
  }
  return Infinity;
}

export function localDayStart(date: string, zone: string) {
  const day = new Date(date + "T00:00:00Z");
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !day.toISOString().startsWith(date)) throw RangeError("Invalid date");
  return timestamp(localRun(day, date + "T00:00", zone));
}

function timestamp(ms: number) {
  if (!Number.isInteger(ms) || !Number.isFinite(new Date(ms).getTime())) throw RangeError("Invalid timestamp");
  return ms;
}

function validate(schedule: Recurrence) {
  if (schedule.kind === "interval") {
    if (!Number.isSafeInteger(schedule.intervalMs) || schedule.intervalMs <= 0) throw RangeError("Invalid interval");
    return;
  }
  if (schedule.kind !== "local" || !["daily", "weekdays"].includes(schedule.days) ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(schedule.time) || !schedule.zone) throw RangeError("Invalid local schedule");
  new Intl.DateTimeFormat("en", { timeZone: schedule.zone });
}

export function nextOccurrence(schedule: Recurrence, now: number): number {
  timestamp(now);
  validate(schedule);
  if (schedule.kind === "interval") return timestamp(now + schedule.intervalMs);
  const { days, time, zone } = schedule;
  const local = localInstant(new Date(now).toISOString(), zone);
  const day = Date.parse(local.slice(0, 10) + "T00:00:00Z");
  for (let i = 0; i < 8; i++) {
    const date = new Date(day + i * 86_400_000);
    if (days === "weekdays" && [0, 6].includes(date.getUTCDay())) continue;
    const wall = date.toISOString().slice(0, 10) + "T" + time;
    const instant = localRun(date, wall, zone);
    if (Number.isFinite(instant) && instant > now) return instant;
  }
  throw RangeError("No valid local occurrence");
}

export function dueOccurrence(schedule: Recurrence, nextRunAtMs: number, nowMs: number) {
  if (timestamp(nextRunAtMs) > timestamp(nowMs)) {
    validate(schedule);
    return { due: false, nextRunAtMs };
  }
  // Keep the original interval anchor when coalescing missed wakes.
  const after = schedule.kind === "interval"
    ? nowMs - (nowMs - nextRunAtMs) % schedule.intervalMs
    : nowMs;
  return { due: true, nextRunAtMs: nextOccurrence(schedule, after) };
}
