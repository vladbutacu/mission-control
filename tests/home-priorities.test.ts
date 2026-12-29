// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { HarnessTask } from "../src/ui/app/types.ts";
import { prioritize, changePriority, deferredTasks } from "../src/ui/features/home/priorities.ts";

const one = { id: "one", title: "Test", projectId: "a", updatedAt: "2026-01-02" } as HarnessTask;
const two = { ...one, id: "two", projectId: "b" };
afterEach(() => { localStorage.clear(); vi.useRealTimers(); });

it("preserves keyboard reorder across refresh, groups duplicates and keeps identical titles independent", () => {
  changePriority("resumable", two, [one, two], "up");
  expect(prioritize("resumable", [one, two, one])).toEqual([two, one]);
  changePriority("resumable", one, [two, one], "pin");
  expect(prioritize("resumable", [two, one])).toEqual([one, two]);
});

it("restores reminders on restart, expiry and changed revision without hiding a new required action", async () => {
  vi.useFakeTimers();
  changePriority("resumable", one, [one], "snooze");
  vi.resetModules();
  const next = await import("../src/ui/features/home/priorities.ts");
  expect(next.prioritize("resumable", [one])).toEqual([]);
  expect(deferredTasks([one])).toEqual([one]);
  expect(prioritize("blocked", [one])).toEqual([one]);
  expect(prioritize("plan_review", [one])).toEqual([one]);
  expect(prioritize("resumable", [{ ...one, updatedAt: "2026-01-03" }])).toHaveLength(1);
  vi.advanceTimersByTime(3600001);
  expect(next.prioritize("resumable", [one])).toHaveLength(1);
});

it("never dismisses approvals and restores eligible dismissed reminders explicitly", () => {
  changePriority("plan_review", one, [one], "dismiss");
  expect(prioritize("plan_review", [one])).toEqual([one]);
  changePriority("resumable", one, [one], "dismiss");
  expect(prioritize("resumable", [one])).toHaveLength(0);
  changePriority("resumable", one, [], "restore");
  expect(prioritize("resumable", [one])).toEqual([one]);
});
