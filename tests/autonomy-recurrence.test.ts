import { expect, test } from "vitest";
import { dueOccurrence, nextOccurrence } from "../src/core/time/recurrence.ts";
import { upcomingRuns } from "../src/assistant/automation.ts";
import { nextRunFor } from "../src/autonomy/job-schedule.ts";

const morning = { kind: "local", days: "daily", time: "08:30", zone: "Europe/Amsterdam" } as const;
const elapsed = { kind: "interval", intervalMs: 86_400_000 } as const;

test.each([
  ["spring", "2027-03-27T07:30:00Z", "2027-03-28T06:30:00Z"],
  ["autumn", "2027-10-30T06:30:00Z", "2027-10-31T07:30:00Z"],
])("%s keeps local mornings and elapsed days distinct", (_, start, expected) => {
  const after = Date.parse(start);
  expect(nextOccurrence(morning, after)).toBe(Date.parse(expected));
  expect(upcomingRuns(morning, after)[0]?.instant).toBe(Date.parse(expected));
  expect(nextOccurrence(elapsed, after)).toBe(after + elapsed.intervalMs);
  expect(nextRunFor("every-1d", start)).toBe(new Date(after + elapsed.intervalMs).toISOString());
});

test("uses the first valid minute in a gap and only the earlier repeated hour", () => {
  const overnight = { ...morning, time: "02:30" };
  expect(nextOccurrence(overnight, Date.parse("2027-03-28T00:59Z"))).toBe(Date.parse("2027-03-28T01:00Z"));
  const first = nextOccurrence(overnight, Date.parse("2027-10-31T00:00Z"));
  expect(first).toBe(Date.parse("2027-10-31T00:30Z"));
  const wake = dueOccurrence(overnight, first, first);
  expect(wake).toEqual({ due: true, nextRunAtMs: Date.parse("2027-11-01T01:30Z") });
  expect(dueOccurrence(overnight, wake.nextRunAtMs, Date.parse("2027-10-31T01:30Z")).due).toBe(false);
});

test("coalesces missed wakes once and retains each schedule's anchor", () => {
  const friday = Date.parse("2027-03-26T07:30Z");
  const sunday = Date.parse("2027-03-28T08:47Z");
  for (const [schedule, expected] of [
    [{ ...morning, days: "weekdays" }, "2027-03-29T06:30Z"],
    [elapsed, "2027-03-29T07:30Z"],
  ] as const) {
    const wake = dueOccurrence(schedule, friday, sunday);
    expect(wake).toEqual({ due: true, nextRunAtMs: Date.parse(expected) });
    expect(dueOccurrence(schedule, wake.nextRunAtMs, sunday)).toEqual({ ...wake, due: false });
  }
  expect(nextOccurrence({ ...morning, days: "weekdays" }, friday)).toBe(Date.parse("2027-03-29T06:30Z"));
});

test("rejects invalid schedules and clocks even before the next wake", () => {
  for (const schedule of [
    { ...elapsed, intervalMs: 0 }, { ...elapsed, intervalMs: -1 }, { ...elapsed, intervalMs: 0.1 },
    { ...morning, time: "24:00" }, { ...morning, zone: "Invalid/Zone" },
  ]) {
    expect(() => nextOccurrence(schedule, 0)).toThrow(RangeError);
    expect(() => dueOccurrence(schedule, 1, 0)).toThrow(RangeError);
  }
  expect(() => dueOccurrence(morning, NaN, 0)).toThrow(RangeError);
});
