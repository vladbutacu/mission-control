import type { ReviewTeamConfig, ReviewTeamRun } from "../../core/review/review-team.ts";
import type { DeliveryTarget } from "../../core/merge-request/delivery.ts";
import type { BudgetPolicy, TaskExecutionBudgetState } from "../../core/tasks/execution-budget.ts";
import type { ExecutionContract } from "../../core/workflows/execution-contract.ts";
import type { JobReview } from "../../shared/job-review.js";
import type { ReviewRemediation } from "../../core/review/rework.ts";
import type { ReviewBeforePush } from "../../core/workflows/local-review.ts";
import type { HarnessSettings } from "../../core/settings.ts";
import type {
  ConnectorsState,
  UpstreamIssue,
  ExecutionState,
  PmStatus,
  Resolution,
  TaskStatus
} from "../../core/types.ts";
import type { AgentConfigBundle } from "../../core/agents/config/types.ts";
import type { ExtensionRegistry } from "../../core/agents/extensions/types.ts";
import type { UsageSnapshots } from "../../core/agents/config/usage.ts";
import type { WorkflowMetadata } from "../../core/workflows/types.ts";
import type { ExecutionPolicy, PlanArtifact, PlanDecision, PlanReviewResult, ReviewPolicy } from "../../core/workflows/review-policy.ts";
import type { SteeringAttempt, SteeringCommand, AuthorAttemptResult } from "../../core/tasks/steering-types.ts";
import type { ForgeReviewRecord } from "../../core/merge-request/types.ts";

export interface WorkflowRun {
  workflowId: string;
  currentStepId: string;
  activeStepIds?: string[];
  completedSteps: string[];
  stepApprovals: Record<string, { stepId: string; status: string; approvedAt?: string }>;
  stepRuns?: Record<string, string[]>;
  executionPolicy?: ExecutionPolicy;
  executionContract?: ExecutionContract;
  reviewPolicy?: ReviewPolicy;
  lastPlanningRunId?: string;
  planArtifacts?: PlanArtifact[];
  planReviews?: PlanReviewResult[];
  planDecision?: PlanDecision;
  planDecisionHistory?: PlanDecision[];
  planQuestion?: string;
}

/** Stored attachment metadata. Embedded on tasks and messages for rendering. */
export interface HarnessAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  source: "intake" | "workflow" | "clickup";
  sourceUrl?: string;
  sourceKey?: string;
  createdAt: string;
}

export interface ArtifactHandoff {
  version: number;
  runId: string;
  stepId: string;
  file: "summary.md";
  status: "pending" | "acknowledged";
  createdAt: string;
  acknowledgedAt?: string;
}

export interface HarnessTask {
  reviewTeamConfig?: ReviewTeamConfig;
  reviewTeamRuns?: ReviewTeamRun[];
  executionBudget?: TaskExecutionBudgetState;
  comparisonFingerprint?: string;
  id: string;
  title: string;
  description: string;
  agent: string;
  source: string;
  upstream?: UpstreamIssue;
  links: Array<{ label: string; url: string }>;
  targets: Array<{ raw: string; path: string; kind: string }>;
  messages: HarnessMessage[];
  activeSteeringAttempt?: SteeringAttempt;
  steeringCommands?: SteeringCommand[];
  validatedAuthorRevision?: AuthorAttemptResult & { runId: string };
  automatedReviewRevision?: { revision: string; runId: string; decision: "approved" | "changes_requested" };
  forgeReview?: ForgeReviewRecord;
  artifactHandoff?: ArtifactHandoff;
  artifactHistory?: ArtifactHandoff[];
  attachments?: HarnessAttachment[];
  statusOverride?: { value: PmStatus; setAt: string };
  resolution?: Resolution;
  pausedAt?: string;
  interruptedAt?: string;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  startedAt?: string;
  completedAt?: string;
  blockedReason?: string;
  runId?: string;
  agentSessionId?: string;
  turnCount?: number;
  branch?: string;
  repoPath?: string;
  projectId?: string;
  workspacePath?: string;
  pushedAt?: string;
  commitCount?: number;
  mergeRequest?: {
    provider: "github" | "gitlab";
    url: string;
    number: number;
    mergedAt?: string;
    state?: "open" | "merged" | "closed";
    checkedAt?: string;
  };
  worktreeCleanedAt?: string;
  reviewState?: string;
  reviewRemediation?: ReviewRemediation;
  reviewRounds?: number;
  lastProgressAt?: string;
  currentActivity?: string;
  effort?: string;
  stageAgentOverrides?: Record<string, string>;
  stageEffortOverrides?: Record<string, string>;
  stageModelPoolOverrides?: Record<string, string>;
  workflowRun?: WorkflowRun;
  label?: "proposal";
  proposalChange?: { kind: string; targetPath: string; content: string };
}

export interface HarnessMessage {
  id: string;
  author: "operator" | "agent" | "system";
  body: string;
  createdAt: string;
  stepId?: string;
  attachments?: HarnessAttachment[];
}

export interface HarnessRun {
  projectId?: string;
  authorResult?: AuthorAttemptResult;
  id: string;
  taskId: string;
  taskTitle: string;
  agent: string;
  status: string;
  startedAt: string;
  completedAt?: string;
  command?: string;
  exitCode?: number;
  blockedReason?: string;
  artifacts: string[];
  modelPoolId?: string;
  stepId?: string;
  effort?: string;
  routingDecision?: {
    harness: string;
    modelPoolId: string;
    source: string;
    reason: string;
    quotaState: string;
    provider: string;
    resolvedModel: string;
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
  stepIds: string[];
  steps: Record<
    string,
    {
      kind: string;
      agent: string;
      approval: string;
      approvalFallback?: "required" | "none";
      skill?: string;
      effort?: string;
      next?: string;
      parallel?: string[];
      join?: string;
      branch?: Record<string, string>;
      reviewProfile?: string;
      modifiesRepo?: boolean;
    }
  >;
  defaults: { author: string; reviewer: string; effort?: string };
  gitPipeline?: {
    remediationStepId: string;
    postPushStepIds: string[];
  };
}

export interface AutonomyJob {
  id: string;
  instructions?: string;
  title: string;
  description: string;
  schedule: string;
  status: string;
  runMode: string;
  approvalPolicy: string;
  lastRunAt?: string;
  lastSummary?: string;
  needsReview?: boolean;
  reviewId?: string;
  lastStatus?: "blocked" | "completed";
  isRunning?: boolean;
  activeRunId?: string;
  scope: "harness" | "project";
  scopeId?: string;
  scopeLabel?: string;
}

export interface MemoryPage {
  id: string;
  revision?: number;
  projectId: string;
  slug?: string;
  title: string;
  type?: string;
  sourceType?: string;
  tags?: string[];
  content?: string;
  snippet?: string;
  score?: number;
  updatedAt?: string;
}

export interface IntakeTicketDraft {
  ready: boolean;
  title: string;
  description: string;
  workflowId: string | null;
  confidence: "high" | "medium" | "low";
  rationale: string;
  suggestNewWorkflow?: {
    suggestedId: string;
    suggestedName: string;
    rationale: string;
    outline?: string;
  } | null;
}

export interface IntakeSession {
  id: string;
  agent: string;
  status: string;
  scope?: { kind: "global" } | { kind: "project"; projectId: string };
  messages: HarnessMessage[];
  queue?: Array<{
    id: string;
    messageId: string;
    status: "pending" | "running" | "completed" | "failed";
    createdAt: string;
    startedAt?: string;
    completedAt?: string;
    lastActivityAt?: string;
    activity?: string;
    taskId?: string;
    error?: string;
  }>;
  pendingDraft?: IntakeTicketDraft;
  createdTaskId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectSummary {
  delivery?: DeliveryTarget;
  executionBudget?: BudgetPolicy;
  id: string;
  name: string;
  repoPath: string;
  repositoryUrl?: string;
  status: "active" | "paused";
  createdAt: string;
  updatedAt: string;
  lastSeenAt?: string;
}

export interface QuickStart {
  label: string;
  prompt: string;
}

export interface QuickstartsFile {
  status: "default" | "generating" | "ready" | "failed";
  quickstarts: QuickStart[];
  generatedAt?: string;
  repoPath?: string;
  error?: string;
}

export type QualityGateStatus = "pending" | "generating" | "ready" | "incomplete" | "failed";

/** A single evidence-backed check in a generated quality-gate config. */
export interface QualityGateCheck {
  name: string;
  category: string;
  command: string;
  required: boolean;
  workingDirectory?: string;
  evidence?: string[];
}

/**
 * A project's generated quality-gate config. Mirrors the backend QualityGateFile
 * minus the heavy intel snapshot (not rendered). `status` drives the panel state
 * and the regenerate polling loop.
 */
export interface QualityGateFile {
  status: QualityGateStatus;
  checks: QualityGateCheck[];
  needsResolution?: string[];
  rationale?: string;
  generatedAt?: string;
  repoPath?: string;
  error?: string;
}

/** Outcome of a single quality-gate check run on demand (POST /quality-gate/run). */
export type CheckResultStatus = "passed" | "failed" | "skipped";

export interface CheckResult {
  name: string;
  command: string;
  status: CheckResultStatus;
  exitCode: number;
  output?: string;
  skipReason?: string;
}

/** Summary returned by running one or all gate checks. */
export interface CheckRunSummary {
  outcome: string;
  pass: boolean;
  skipped: boolean;
  results: CheckResult[];
}

export interface AgentSummary {
  id: string;
  displayName: string;
  supportsEffort: boolean;
}

export interface AppState {
  root: string;
  settings?: HarnessSettings;
  agents?: AgentSummary[];
  agentConfig?: AgentConfigBundle;
  agentExtensions?: ExtensionRegistry;
  backupSchedule?: BackupScheduleState;
  agentUsageSnapshots?: UsageSnapshots;
  connectors: ConnectorsState;
  tasks: HarnessTask[];
  runs: HarnessRun[];
  memoryPages: MemoryPage[];
  autonomyJobs: AutonomyJob[];
  jobReviews?: JobReview[];
  projects?: ProjectSummary[];
  workflows?: WorkflowSummary[];
  workflow?: WorkflowMetadata;
  stageAgentOverrides?: Record<string, string>;
  stageModelPoolOverrides?: Record<string, string>;
  /** Legacy step-only overrides shared by multiple workflows; require explicit adoption. */
  ambiguousStageAgentOverrides?: Record<string, string>;
  ambiguousStageModelPoolOverrides?: Record<string, string>;
  inflightTaskIds?: string[];
  /** Interactive PTY turns waiting for operator Done/Block. */
  interactiveSessions?: Array<{
    taskId: string;
    terminalSessionId?: string;
    runId?: string;
  }>;
  activityThresholds?: { staleMs: number; longRunMs: number };
  intakeSession?: IntakeSession;
  /** Desktop editors offered by the ticket "Open worktree" handoff. */
  editors?: EditorOption[];
}

export interface BackupScheduleState {
  enabled: boolean;
  destination: string;
  intervalHours: number;
  retentionCount: number;
  installationId: string;
  restorePaused: boolean;
  lastAttemptAt: string | null;
  lastSuccessfulBackup: { archivePath: string; completedAt: string } | null;
  latestFailure: { attemptedAt: string; message: string } | null;
  latestRotationFailure: { attemptedAt: string; message: string } | null;
}

/** Catalog entry for a desktop editor the operator can hand a worktree off to. */
export interface EditorOption {
  id: string;
  label: string;
}

/** @deprecated Derived at runtime — use task-status helpers instead. */
export type { TaskStatus, PmStatus, Resolution, ExecutionState };
