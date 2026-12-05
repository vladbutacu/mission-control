import type { WorkflowSummary } from "@ui/app/types.js";
import type { WorkflowMetadata } from "@harness/core/workflows/types.ts";

const defaults = { author: "auto", reviewer: "auto", effort: "medium" } as const;

const terminal = { kind: "terminal", agent: "none", approval: "none", skill: "operator-handoff" } as const;
const mergeRequest = { kind: "create_merge_request", agent: "none", approval: "none" } as const;

export const DEMO_WORKFLOWS: WorkflowSummary[] = [
  {
    id: "code-feature",
    name: "Code Feature",
    initial: "plan",
    stepIds: ["plan", "plan_gate", "implement", "create_merge_request", "resolve_conflicts", "review", "handoff"],
    steps: {
      plan: { kind: "conversation", agent: "author", approval: "none", skill: "product-discovery", effort: "medium", next: "plan_gate" },
      plan_gate: { kind: "agent_turn", agent: "none", approval: "required", effort: "medium", next: "implement" },
      implement: { kind: "agent_turn", agent: "author", approval: "required", skill: "pr-driven-execution", effort: "high", next: "create_merge_request" },
      create_merge_request: { ...mergeRequest, next: "resolve_conflicts" },
      resolve_conflicts: { kind: "resolve_conflicts", agent: "none", approval: "none", next: "review", branch: { conflicts: "implement" } },
      review: { kind: "review", agent: "reviewer", approval: "none", skill: "code-review", effort: "medium", branch: { approved: "handoff", changes_requested: "implement" }, reviewProfile: "code" },
      handoff: { ...terminal }
    },
    defaults: { ...defaults },
    gitPipeline: { remediationStepId: "implement", postPushStepIds: ["implement", "create_merge_request", "resolve_conflicts", "review", "handoff"] }
  },
  {
    id: "bugfix",
    name: "Bugfix",
    initial: "investigate",
    stepIds: ["investigate", "plan_gate", "fix", "create_merge_request", "resolve_conflicts", "review", "handoff"],
    steps: {
      investigate: { kind: "agent_turn", agent: "author", approval: "none", skill: "technical-investigation", effort: "high", next: "plan_gate", modifiesRepo: false },
      plan_gate: { kind: "agent_turn", agent: "none", approval: "discretionary", next: "fix" },
      fix: { kind: "agent_turn", agent: "author", approval: "discretionary", skill: "pr-driven-execution", effort: "high", next: "create_merge_request" },
      create_merge_request: { ...mergeRequest, next: "resolve_conflicts" },
      resolve_conflicts: { kind: "resolve_conflicts", agent: "none", approval: "none", next: "review", branch: { conflicts: "fix" } },
      review: { kind: "review", agent: "reviewer", approval: "none", skill: "code-review", effort: "high", branch: { approved: "handoff", changes_requested: "fix" }, reviewProfile: "code" },
      handoff: { ...terminal }
    },
    defaults: { ...defaults },
    gitPipeline: { remediationStepId: "fix", postPushStepIds: ["fix", "create_merge_request", "resolve_conflicts", "review", "handoff"] }
  },
  {
    id: "frontend-ui-change",
    name: "Frontend UI Change",
    initial: "ux_scope",
    stepIds: ["ux_scope", "implementation_plan", "implement_ui", "create_merge_request", "resolve_conflicts", "review", "handoff"],
    steps: {
      ux_scope: { kind: "conversation", agent: "author", approval: "none", skill: "product-discovery", effort: "medium", next: "implementation_plan" },
      implementation_plan: { kind: "agent_turn", agent: "author", approval: "none", skill: "technical-investigation", effort: "high", next: "implement_ui", modifiesRepo: false },
      implement_ui: { kind: "agent_turn", agent: "author", approval: "required", skill: "pr-driven-execution", effort: "high", next: "create_merge_request" },
      create_merge_request: { ...mergeRequest, next: "resolve_conflicts" },
      resolve_conflicts: { kind: "resolve_conflicts", agent: "none", approval: "none", next: "review", branch: { conflicts: "implement_ui" } },
      review: { kind: "review", agent: "reviewer", approval: "none", skill: "code-review", effort: "medium", branch: { approved: "handoff", changes_requested: "implement_ui" }, reviewProfile: "frontend" },
      handoff: { ...terminal }
    },
    defaults: { ...defaults },
    gitPipeline: { remediationStepId: "implement_ui", postPushStepIds: ["implement_ui", "create_merge_request", "resolve_conflicts", "review", "handoff"] }
  },
  {
    id: "docs-update",
    name: "Docs Update",
    initial: "docs_scope",
    stepIds: ["docs_scope", "draft_docs", "review", "handoff"],
    steps: {
      docs_scope: { kind: "conversation", agent: "author", approval: "none", skill: "content-production", effort: "medium", next: "draft_docs" },
      draft_docs: { kind: "agent_turn", agent: "author", approval: "required", skill: "content-production", effort: "medium", next: "review" },
      review: { kind: "review", agent: "reviewer", approval: "none", skill: "content-production", effort: "high", branch: { approved: "handoff", changes_requested: "draft_docs" }, reviewProfile: "technical-doc" },
      handoff: { ...terminal }
    },
    defaults: { ...defaults }
  }
];

/** The default workflow with the agent chosen for each stage, as the Settings page shows it. */
export const DEMO_DEFAULT_WORKFLOW: WorkflowMetadata = {
  id: "code-feature",
  name: "Code Feature",
  initial: "plan",
  planReview: { planningStepId: "plan", gateStepId: "plan_gate", implementationStepId: "implement" },
  defaults: { ...defaults },
  steps: {
    plan: { kind: "conversation", agent: "author", skill: "product-discovery", approval: "none", effort: "medium", next: "plan_gate" },
    plan_gate: { kind: "agent_turn", agent: "none", approval: "required", effort: "medium", next: "implement" },
    implement: { kind: "agent_turn", agent: "author", skill: "pr-driven-execution", approval: "required", effort: "high", next: "create_merge_request" },
    create_merge_request: { kind: "create_merge_request", agent: "none", approval: "none", next: "resolve_conflicts" },
    resolve_conflicts: { kind: "resolve_conflicts", agent: "none", approval: "none", next: "review", branch: { conflicts: "implement" } },
    review: { kind: "review", agent: "reviewer", skill: "code-review", effort: "medium", approval: "none", branch: { approved: "handoff", changes_requested: "implement" } },
    handoff: { kind: "terminal", agent: "none", skill: "operator-handoff", approval: "none" }
  },
  stageAgents: [
    { stage: "plan", role: "author", agent: "claude", source: "workflow-default" },
    { stage: "implement", role: "author", agent: "claude", source: "workflow-default" },
    { stage: "review", role: "reviewer", agent: "codex", source: "workflow-default" }
  ]
};
