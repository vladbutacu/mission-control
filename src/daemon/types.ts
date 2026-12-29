import type { AgentRunner } from "../runners/types.ts";
import type { EffortLevel, ExecutionState, HarnessTask, SkillRevision } from "../core/types.ts";
import type { ModelPoolId, ToolId } from "../core/types.ts";
import type { RouteRequest, RoutingExplanation } from "../core/agents/config/optimizer.ts";
import type { ResolvedRouting } from "../core/agents/stage-agents.ts";
import type { PreparedWorkspace } from "../core/worktrees/worktrees.ts";
import type { WorkflowStep } from "../core/workflows/index.ts";
import type { createRun } from "../core/tasks/runs.ts";
import type { WorkflowDefinition } from "../core/workflows/index.ts";
import type { ToolExtension } from "../core/agents/extensions/types.ts";

export interface ProcessOptions {
  retryToken?: string;
  retryFrom?: { runId: string; stepId: string; reason: string; attempts: number };
  runner?: AgentRunner;
  reviewerRunner?: AgentRunner;
  wait?: boolean;
  /** Internal deterministic eval hook; skips forge/conflict side effects. */
  replayExternalSteps?: boolean;
  /** Override the autonomous attempt's provider deadline for deterministic tests. */
  attemptTimeoutMs?: number;
  /** Deterministic CLI availability for routing integration tests. */
  installedToolIds?: Set<ToolId>;
}

export interface TurnSummary {
  runId: string;
  execution: ExecutionState;
}

export interface RunTurnInternal {
  budgetDeadline?: number;
  budgetEnabled?: boolean;
  requiredSkill?: { section: string; revision: SkillRevision };
  task: HarnessTask;
  prompt: string;
  agent: ToolId;
  modelPoolId: ModelPoolId;
  /** Whether the selected model accepts a mutable effort setting. */
  supportsEffort: boolean;
  effectiveEffort?: EffortLevel;
  workspace: PreparedWorkspace;
  resolvedRunner: AgentRunner;
  options?: ProcessOptions;
  turnNumber: number;
  isFirstTurn: boolean;
  step: WorkflowStep;
  enabledExtensionIds?: string[];
  extensionEntries?: ToolExtension[];
  reviewer?: { round: number; revision?: string; baseRevision?: string; planVersion?: number };
  checksRemediation?: { round: number };
  conversation?: boolean;
  routingContext?: {
    routing: ResolvedRouting;
    routeRequest: RouteRequest;
    explanation: RoutingExplanation | null;
  };
}

export interface AdvanceAuthorTurnContext {
  task: HarnessTask;
  workflow: WorkflowDefinition;
  run: Awaited<ReturnType<typeof createRun>>;
  replyBody: string;
  workspace: PreparedWorkspace;
  options?: ProcessOptions;
  baseUpdates: Partial<HarnessTask>;
  statusClear?: Array<keyof HarnessTask>;
  runId: string;
  completedAt: string;
  advancedTask?: HarnessTask;
}

export const MAX_RESUME_ATTEMPTS = 3;

export function now(): string {
  return new Date().toISOString();
}
