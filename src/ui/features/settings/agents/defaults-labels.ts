import type { RoutingPolicyConfig } from "../../../../core/agents/config/types.ts";
import { ui } from "@ui/app/state.js";

const FALLBACK_AGENT_OPTIONS = ["grok", "claude", "codex", "opencode"] as const;

export function agentOptions(): Array<{ value: string; label: string }> {
  const agents = ui.data?.agents;
  if (agents?.length) return agents.map((agent) => ({ value: agent.id, label: agent.displayName }));
  return FALLBACK_AGENT_OPTIONS.map((agent) => ({ value: agent, label: agent }));
}

export function spendingLabel(policy: RoutingPolicyConfig): string {
  const base = policy.costPreference === "included-first"
    ? "Prefer free and included usage"
    : policy.costPreference === "no-extra-spend"
      ? "Only free or included models"
      : "Use tool preferences";
  return policy.allowMetered && policy.costPreference !== "no-extra-spend" ? `${base} · metered allowed` : base;
}
