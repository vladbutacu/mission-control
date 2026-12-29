import { describe, expect, it } from "vitest";
import { effectiveBudget, admitBudget, extendBudget, recordBudgetUsage, validateBudgetPolicy } from "../src/core/tasks/execution-budget.ts";

const policy = { elapsedMs: 1000, attempts: 3, rounds: 1, meteredUsd: 2, unknownCost: "block" as const };
describe("task execution budget", () => {
  it("counts attempts and rounds across steps and restored state, including sleep", () => {
    const first = admitBudget(undefined, policy, { runId: "a", round: false, now: 100 });
    expect(first.allowed).toBe(true);
    const second = admitBudget(JSON.parse(JSON.stringify(first.state)), policy, { runId: "b", round: true, now: 200 });
    expect(second.allowed).toBe(true);
    expect(admitBudget(second.state, policy, { runId: "c", round: true, now: 300 }).reason).toMatch(/round/i);
    expect(admitBudget(second.state, policy, { runId: "d", round: false, now: 1100 }).reason).toMatch(/time/i);
    expect(admitBudget(second.state, policy, { runId: "b", round: true, now: 200 }).reason).toMatch(/already/i);
  });
  it("accounts only once for metered usage and blocks unknown cost when configured", () => {
    const initial = admitBudget(undefined, policy, { runId: "a", round: false, now: 100 }).state;
    const charged = recordBudgetUsage(initial, "a", { billing: "metered", usd: 2 });
    expect(recordBudgetUsage(charged, "a", { billing: "metered", usd: 2 })).toEqual(charged);
    expect(admitBudget(charged, policy, { runId: "b", round: false, now: 200 }).reason).toMatch(/spend/i);
    const unknown = recordBudgetUsage(initial, "a", { billing: "metered" });
    expect(admitBudget(unknown, policy, { runId: "b", round: false, now: 200 }).reason).toMatch(/unknown/i);
    expect(recordBudgetUsage(initial, "a", { billing: "included", usd: 20 }).meteredUsd).toBe(0);
  });
  it("records explicit extensions without resetting counters", () => {
    const first = admitBudget(undefined, policy, { runId: "a", round: false, now: 100 }).state;
    const extended = extendBudget(first, { ...policy, attempts: 5 }, "operator approved", 300);
    expect(extended.attempts).toBe(1);
    expect(extended.extensions).toEqual([{ at: 300, reason: "operator approved", policy: { ...policy, attempts: 5 } }]);
    expect(() => extendBudget(first, policy, "", 300)).toThrow();
    expect(() => validateBudgetPolicy({ attempts: -1 })).toThrow();
  });
});

it("retains the captured project policy after defaults change or disappear", () => {
  const { state } = admitBudget(undefined, policy, { runId: "one", now: 1, round: false });
  expect(effectiveBudget(undefined, state)).toEqual(policy);
  expect(effectiveBudget({ ...policy, attempts: 99 }, state)).toEqual(policy);
});
