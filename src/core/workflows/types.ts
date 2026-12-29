import type { ToolId, EffortLevel } from "../types.ts";
import type { ReasoningClass } from "../agents/config/types.ts";
import type { ReviewBeforePush } from "./local-review.ts";

export type ReviewProfileId =
  | "code"
  | "frontend"
  | "technical-doc"
  | "content"
  | "data"
  | "decision"
  | "incident"
  | "support";

export const REVIEW_PROFILE_IDS = [
  "code",
  "frontend",
  "technical-doc",
  "content",
  "data",
  "decision",
  "incident",
  "support"
] as const satisfies readonly ReviewProfileId[];

export type WorkflowStepKind =
  | "conversation"
  | "agent_turn"
  | "create_merge_request"
  | "resolve_conflicts"
  | "review"
  | "terminal";
export type WorkflowStepApproval = "required" | "discretionary" | "none";
export type WorkflowStepAgent = "none" | "author" | "reviewer" | ToolId;

export interface WorkflowAgentDefaults {
  /** Tool preference for automatic routing, or `auto` to defer to the app default. */
  author: ToolId | "auto";
  reviewer: ToolId | "auto";
  /** Fallback effort when a step does not declare its own. */
  effort?: EffortLevel;
}

export interface WorkflowStep {
  id: string;
  kind: WorkflowStepKind;
  agent: WorkflowStepAgent;
  skill?: string;
  /** Human-readable step goal surfaced in agent prompts. */
  objective?: string;
  /** Artifact the step must produce before advancing. */
  requiredArtifact?: string;
  /** Allowed action verbs for this step contract. */
  allowedActions?: string[];
  /** Context the agent should assume at step entry. */
  entryContext?: string;
  /** Conditions that mark this step complete. */
  exitCriteria?: string;
  /** Risk classification for operator review (e.g. repo-mutation). */
  riskClass?: string;
  /** Who or what consumes this step's output next. */
  downstreamConsumer?: string;
  /** Extension ids to enable for agent turns on this step. */
  extensions?: string[];
  approval: WorkflowStepApproval;
  approvalFallback?: "required" | "none";
  /** When true, the harness prepares an isolated git worktree (and branch) for this step. */
  modifiesRepo?: boolean;
  /** Reasoning effort for agent turns on this step. */
  effort?: EffortLevel;
  /** Minimum model reasoning class required for this step. */
  minimumReasoningClass?: ReasoningClass;
  /** Optional override for generated merge request title. */
  mergeRequestTitle?: string;
  /** Optional override for generated merge request description. */
  mergeRequestDescription?: string;
  /** Artifact-specific review rubric for review steps. */
  reviewProfile?: ReviewProfileId;
  reviewCheckEvidence?: "recorded";
  /** When set, overrides profile default for independent verification. */
  reviewerIndependence?: boolean;
  next?: string;
  /** Fan-out: start these steps concurrently. */
  parallel?: string[];
  /** Fan-in target after parallel branches complete. */
  join?: string;
  joinPolicy?: "all" | "any";
  branch?: Record<string, string>;
}

export interface WorkflowDefinition {
  id: string;
  name: string;
  supersedes?: string;
  /** Previous versions ordered from nearest to oldest, resolved when loading workflows. */
  ancestors?: string[];
  initial: string;
  defaults: WorkflowAgentDefaults;
  steps: Record<string, WorkflowStep>;
  planReview?: {
    planningStepId: string;
    reviewStepId?: string;
    gateStepId: string;
    implementationStepId: string;
  };
}

export interface WorkflowSummary {
  id: string;
  name: string;
  supersedes?: string;
  familyId?: string;
  supersededBy?: string;
  reviewBeforePush?: ReviewBeforePush;
  initial: string;
  planReview?: WorkflowDefinition["planReview"];
  stepIds: string[];
  steps: Record<
    string,
    {
      kind: string;
      modifiesRepo?: boolean;
      agent: string;
      approval: string;
      approvalFallback?: "required" | "none";
      skill?: string;
      extensions?: string[];
      effort?: string;
      minimumReasoningClass?: ReasoningClass;
      next?: string;
      parallel?: string[];
      join?: string;
      branch?: Record<string, string>;
    }
  >;
  defaults: WorkflowAgentDefaults;
  gitPipeline?: {
    remediationStepId: string;
    postPushStepIds: string[];
  };
}

export interface WorkflowMetadata {
  id: string;
  name: string;
  initial: string;
  planReview?: WorkflowDefinition["planReview"];
  defaults: WorkflowAgentDefaults;
  steps: Record<
    string,
    {
      kind: string;
      modifiesRepo?: boolean;
      agent: string;
      skill?: string;
      approval: string;
      approvalFallback?: "required" | "none";
      effort?: string;
      minimumReasoningClass?: ReasoningClass;
      next?: string;
      branch?: Record<string, string>;
    }
  >;
  stageAgents: Array<{
    stage: string;
    role: string;
    agent: string | null;
    source: string;
    override?: string;
  }>;
}

export const DEFAULT_WORKFLOW_ID = "code-feature";

export const VALID_KINDS = new Set<WorkflowStepKind>([
  "conversation",
  "agent_turn",
  "create_merge_request",
  "resolve_conflicts",
  "review",
  "terminal"
]);
export const VALID_APPROVALS = new Set<WorkflowStepApproval>(["required", "discretionary", "none"]);
export const VALID_EFFORT_LEVELS = new Set<EffortLevel>(["low", "medium", "high", "xhigh", "max"]);

export const VALID_REVIEW_PROFILE_IDS = new Set<ReviewProfileId>(REVIEW_PROFILE_IDS);

export const BUNDLED_WORKFLOW_IDS = [
  "code-feature",
  "code-feature-v2",
  "code-feature-v3",
  "bugfix",
  "bugfix-v2",
  "frontend-ui-change",
  "frontend-ui-change-v2",
  "technical-debt",
  "technical-debt-v2",
  "product-spec",
  "ux-research",
  "write-document",
  "docs-update",
  "blog-post",
  "seo-investigation",
  "marketing-asset",
  "customer-support",
  "incident-response",
  "infrastructure-change",
  "infrastructure-change-v2",
  "data-analysis"
] as const;
