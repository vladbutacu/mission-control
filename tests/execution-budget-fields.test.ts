import { describe, expect, it } from "vitest";
import { budgetDraft, parseBudgetDraft } from "../src/ui/shared/budget-draft.ts";

describe("execution budget fields", () => {
  it("round trips limits and converts minutes to milliseconds", () => {
    const policy = { elapsedMs: 120000, attempts: 4, rounds: 0, meteredUsd: 1.5, unknownCost: "block" as const };
    expect(parseBudgetDraft(budgetDraft(policy))).toEqual(policy);
  });
  it("rejects invalid numbers and empty enabled policies", () => {
    expect(() => parseBudgetDraft({ ...budgetDraft(), attempts: "-1" })).toThrow();
    expect(() => parseBudgetDraft(budgetDraft())).toThrow();
  });
});
