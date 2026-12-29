export interface BudgetPolicy {
  elapsedMs?: number;
  attempts?: number;
  rounds?: number;
  meteredUsd?: number;
  unknownCost: "block" | "allow";
}

export interface TaskExecutionBudgetState {
  startedAt: number;
  policy: BudgetPolicy;
  attempts: number;
  rounds: number;
  meteredUsd: number;
  unknownCost: boolean;
  runs: Record<string, { billed: boolean; cost?: number; attempts?: number }>;
  extensions: Array<{ at: number; reason: string; policy: BudgetPolicy }>;
}

export function validateBudgetPolicy(value: unknown): BudgetPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid execution budget.");
  const p = value as Record<string, unknown>;
  if (Object.keys(p).some(key => !["elapsedMs", "attempts", "rounds", "meteredUsd", "unknownCost"].includes(key)) ||
      (p["unknownCost"] !== "block" && p["unknownCost"] !== "allow")) throw new Error("Invalid execution budget policy.");
  for (const key of ["elapsedMs", "attempts", "rounds", "meteredUsd"] as const) {
    const n = p[key];
    if (n !== undefined && (typeof n !== "number" || !Number.isFinite(n) ||
        (key === "rounds" ? n < 0 : n <= 0) || (key !== "meteredUsd" && !Number.isSafeInteger(n)))) {
      throw new Error(`Invalid execution budget ${key}.`);
    }
  }
  return { ...p } as unknown as BudgetPolicy;
}

export function effectiveBudget(policy: BudgetPolicy | undefined, state?: TaskExecutionBudgetState): BudgetPolicy | undefined {
  return state?.policy ?? policy;
}

export function budgetDeadline(state: TaskExecutionBudgetState, policy: BudgetPolicy): number | undefined {
  return policy.elapsedMs === undefined ? undefined : state.startedAt + policy.elapsedMs;
}

export function admitBudget(
  previous: TaskExecutionBudgetState | undefined, supplied: BudgetPolicy,
  input: { runId: string; round: boolean; now: number; attempts?: number }
): { allowed: boolean; state: TaskExecutionBudgetState; reason?: string } {
  const policy = validateBudgetPolicy(effectiveBudget(supplied, previous));
  const state: TaskExecutionBudgetState = previous ?? {
    startedAt: input.now, policy, attempts: 0, rounds: 0, meteredUsd: 0, unknownCost: false, runs: {}, extensions: []
  };
  const attempts = input.attempts ?? 1;
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw Error("Invalid attempt count.");
  const deadline = budgetDeadline(state, policy);
  const reason = Object.hasOwn(state.runs, input.runId) ? "Run already admitted." :
    deadline !== undefined && input.now >= deadline ? "Execution time budget exhausted." :
    policy.attempts !== undefined && state.attempts + attempts > policy.attempts ? "Execution attempts budget exhausted." :
    input.round && policy.rounds !== undefined && state.rounds >= policy.rounds ? "Review and remediation round budget exhausted." :
    policy.meteredUsd !== undefined && state.meteredUsd >= policy.meteredUsd ? "Metered spend budget exhausted." :
    policy.meteredUsd !== undefined && state.unknownCost && policy.unknownCost === "block" ? "Unknown metered cost blocks execution." : undefined;
  if (reason) return { allowed: false, state, reason };
  return { allowed: true, state: { ...state, policy, attempts: state.attempts + attempts,
    rounds: state.rounds + Number(input.round), runs: { ...state.runs, [input.runId]: { billed: false, ...(attempts > 1 && { attempts }) } } } };
}

export function recordBudgetUsage(
  state: TaskExecutionBudgetState, runId: string,
  usage: { billing?: string; usd?: number; incomplete?: boolean }
): TaskExecutionBudgetState {
  if (!Object.hasOwn(state.runs, runId) || state.runs[runId]?.billed) return state;
  const cost = typeof usage.usd === "number" && Number.isFinite(usage.usd) && usage.usd >= 0 ? usage.usd : undefined;
  const unknown = usage.billing !== "included" && usage.billing !== "free" &&
    (usage.billing !== "metered" || cost === undefined || usage.incomplete === true);
  const charge = usage.billing === "metered" ? cost : undefined;
  return { ...state, meteredUsd: state.meteredUsd + (charge ?? 0), unknownCost: state.unknownCost || unknown,
    runs: { ...state.runs, [runId]: { billed: true, ...(charge === undefined ? {} : { cost: charge }) } } };
}

export function extendBudget(state: TaskExecutionBudgetState, policy: BudgetPolicy, reason: string, at: number): TaskExecutionBudgetState {
  if (!reason.trim()) throw new Error("An operator reason is required.");
  return { ...state, policy: validateBudgetPolicy(policy), extensions: [...state.extensions, { at, reason: reason.trim(), policy: validateBudgetPolicy(policy) }] };
}

export function initialBudget(policy: BudgetPolicy): TaskExecutionBudgetState {
  return { startedAt: 0, policy: validateBudgetPolicy(policy), attempts: 0, rounds: 0,
    meteredUsd: 0, unknownCost: false, runs: {}, extensions: [] };
}
