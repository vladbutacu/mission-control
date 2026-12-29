import { expect, it } from "vitest";
import { draftMatches, draftTarget } from "../src/ui/features/tasks/detail/workflow/panel/draft-target.ts";

it("requires a fresh review when a draft's ticket, step or run changes", () => {
  const target = draftTarget("a", "plan", "run1");
  expect(draftMatches(target, draftTarget("a", "plan", "run1"))).toBe(true);
  for (const other of [draftTarget("b", "plan", "run1"), draftTarget("a", "review", "run1"), draftTarget("a", "plan", "run2")]) {
    expect(draftMatches(target, other)).toBe(false);
  }
  expect(draftMatches(null, target)).toBe(false);
});
