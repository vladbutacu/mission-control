import { validateBudgetPolicy, type BudgetPolicy } from "../../core/tasks/execution-budget.ts";

export function budgetDraft(policy?: BudgetPolicy) {
  return {
    minutes: policy?.elapsedMs === undefined ? "" : String(policy.elapsedMs / 60000),
    attempts: policy?.attempts === undefined ? "" : String(policy.attempts),
    rounds: policy?.rounds === undefined ? "" : String(policy.rounds),
    meteredUsd: policy?.meteredUsd === undefined ? "" : String(policy.meteredUsd),
    unknownCost: policy?.unknownCost ?? "block" as BudgetPolicy["unknownCost"]
  };
}

export type BudgetDraft = ReturnType<typeof budgetDraft>;

export function parseBudgetDraft(draft: BudgetDraft): BudgetPolicy {
  const values = [draft.minutes, draft.attempts, draft.rounds, draft.meteredUsd];
  if (!values.some(value => value.trim())) throw new Error("Enter at least one budget limit.");
  if (values.some(value => value.trim() && !/^\d+(?:\.\d+)?$/.test(value.trim()))) throw new Error("Enter valid budget limits.");
  return validateBudgetPolicy({
    ...(draft.minutes.trim() ? { elapsedMs: Number(draft.minutes) * 60000 } : {}),
    ...(draft.attempts.trim() ? { attempts: Number(draft.attempts) } : {}),
    ...(draft.rounds.trim() ? { rounds: Number(draft.rounds) } : {}),
    ...(draft.meteredUsd.trim() ? { meteredUsd: Number(draft.meteredUsd) } : {}),
    unknownCost: draft.unknownCost
  });
}
