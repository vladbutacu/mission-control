import type { RoutingPolicyConfig } from "../../../../core/agents/config/types.ts";

export function spendingLabel(policy: RoutingPolicyConfig): string {
  const base = policy.costPreference === "included-first"
    ? "Prefer free and included usage"
    : policy.costPreference === "no-extra-spend"
      ? "Only free or included models"
      : "Use tool preferences";
  return policy.allowMetered && policy.costPreference !== "no-extra-spend" ? `${base} · metered allowed` : base;
}
