import { expect, it } from "vitest";
import { localTimeOptions } from "../src/core/time/recurrence.ts";
import { quietHours } from "../src/assistant/personal/reminder-time.ts";

it("offers both occurrences of a repeated hour without moving a missing hour", () => {
  const zone = "Europe/Amsterdam";
  expect(localTimeOptions("2027-10-31", "02:30", zone)).toEqual([
    Date.parse("2027-10-31T02:30+02:00"), Date.parse("2027-10-31T02:30+01:00"),
  ]);
  expect(localTimeOptions("2027-03-28", "02:30", zone)).toEqual([]);
});

it("checks dates and clocks before mapping a choice to an instant", () => {
  expect(localTimeOptions("2027-02-29", "09:00", "UTC")).toEqual([]);
  expect(localTimeOptions("2027-03-10", "24:00", "UTC")).toEqual([]);
  expect(() => localTimeOptions("2027-03-10", "10:00", "Unknown/Place")).toThrow(RangeError);
  expect(localTimeOptions("2027-04-04", "01:40", "Australia/Lord_Howe")).toEqual([
    Date.parse("2027-04-04T01:40+11:00"), Date.parse("2027-04-04T01:40+10:30"),
  ]);
});

it("uses the same quiet window for the reminder editor and delivery", () => {
  const zone = "Europe/Amsterdam";
  const times = ["07:59", "08:00", "21:59", "22:00"];
  expect(times.map(time => quietHours(Date.parse("2027-04-04T" + time + "+02:00"), zone)))
    .toEqual([true, false, false, true]);
});
