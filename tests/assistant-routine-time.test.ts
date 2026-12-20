import { expect, it } from "vitest";
import { nextCheckAfterEdit, validCheckMinutes } from "../src/assistant/personal/routine-time.ts";

const start = Date.parse("2027-01-03T08:00:00Z");
const minute = 60_000;
const row = { state: "active", minutes: 60, next: start + 60 * minute, expires: start + 120 * minute } as const;

it("keeps a paused check paused when its interval changes", () => {
  expect(nextCheckAfterEdit({ ...row, state: "paused", next: null }, 15, start)).toBeNull();
});

it("offers the next future boundary within the existing permission", () => {
  expect(nextCheckAfterEdit(row, 15, start + 30 * minute)).toBe(start + 45 * minute);
  expect(nextCheckAfterEdit(row, 90, start + 30 * minute)).toBe(start + 90 * minute);
  expect(nextCheckAfterEdit(row, 120, start)).toBeNull();
  expect(nextCheckAfterEdit({ ...row, renewal: true }, 15, start)).toBeNull();
  expect([4, 5, 5.5, 1440, 1441, "10"].map(validCheckMinutes)).toEqual([false, true, false, true, false, false]);
});
