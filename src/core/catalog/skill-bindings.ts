export const portable: Readonly<Record<string, string>> = {
  "content-production": "agentkit:writing/references/prose.md",
  "customer-support-triage": "agentkit:writing/references/support-triage.md",
  "data-analysis": "agentkit:inquiry/references/data-analysis.md",
  "frontend-qa": "agentkit:frontend/references/qa-gates.md",
  "incident-response": "agentkit:engineering/references/incident-response.md",
  "infrastructure-change": "agentkit:engineering/references/infrastructure-change.md",
  "product-discovery": "agentkit:design/references/product-discovery.md",
  "release-readiness": "agentkit:engineering/references/release-readiness.md",
  "seo-growth": "agentkit:frontend/references/search-discovery.md",
};

export const operations: Readonly<Record<string, string | null>> = {
  "add-agent-cli": null,
  "code-review": "agentkit:engineering/references/code-review.md",
  "debug-prior-runs": "agentkit:engineering/references/debugging.md",
  "harness-checks": null,
  "harness-memory": null,
  "harness-quality": "agentkit:engineering/references/verification.md",
  "harness-skill-author": "agentkit:writing/references/writing-for-agents.md",
  "harness-turn-loop": null,
  "operator-handoff": null,
  "pr-driven-execution": "agentkit:engineering/references/verification.md",
  "proposal-first": null,
  "tech-debt-capture": null,
  "technical-investigation": "agentkit:design/references/codebase-design.md",
};

export const defaultSkillNames = [...Object.keys(operations), ...Object.keys(portable)].sort();

export function agentKitBinding(name: string): string | undefined {
  if (name.startsWith("agentkit:")) return name;
  if (Object.hasOwn(portable, name)) return portable[name];
  return Object.hasOwn(operations, name) ? operations[name] ?? undefined : undefined;
}
