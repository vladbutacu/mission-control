import { dueOccurrence } from "../../core/time/recurrence.ts";
import type { PersonalRoutine } from "./contract.ts";

export const checkPurpose = "Review Inbox and open follow-ups";

export function validCheckTitle(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 1024 && !/\p{Cc}/u.test(value);
}

type Check = Pick<PersonalRoutine, "state" | "minutes" | "next" | "expires" | "renewal">;

export function validCheckMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 5 && value <= 1440;
}

export function wouldRequireRenewal(row: Check, minutes: number, now: number) {
  return row.state === "paused" && !row.renewal && now + minutes * 60_000 >= row.expires;
}

export function nextCheckAfterEdit(row: Check, minutes: number, now: number): number | null {
  if (!validCheckMinutes(minutes) || row.state === "paused" || row.renewal || row.next === null) return null;
  if (minutes === row.minutes) return row.next;
  const anchor = row.next - row.minutes * 60_000;
  const intervalMs = minutes * 60_000;
  const next = dueOccurrence({ kind: "interval", intervalMs }, anchor + intervalMs, now).nextRunAtMs;
  return next < row.expires ? next : null;
}
