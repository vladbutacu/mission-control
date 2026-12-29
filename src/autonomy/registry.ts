import { reconcileLinkedIssues } from "../connectors/issue-closure.ts";
import type { AutonomyRunResult } from "./job-types.ts";
import type { ProjectRecord } from "../core/projects/registry.ts";
import { runMergeStatusSweep } from "./handlers/merge-status-sweep.ts";
import { runWorktreeCleanupSweep } from "./handlers/worktree-cleanup.ts";
import { runWorkflowReconcileSweep } from "./handlers/workflow-reconcile-sweep.ts";
import { runSourcePoll } from "./handlers/source-poll.ts";
import { runClickUpTicketSync } from "./handlers/clickup-ticket-sync.ts";

export interface AutonomyJobContext {
  project?: ProjectRecord;
}

export type AutonomyJobHandler = (
  root: string,
  context?: AutonomyJobContext
) => Promise<AutonomyRunResult>;

export function registeredJobHandler(
  handlers: Record<string, AutonomyJobHandler>, id: string
): AutonomyJobHandler | undefined {
  return Object.getOwnPropertyDescriptor(handlers, id)?.value;
}

/**
 * Cross-cutting daemon-maintenance jobs that operate on harness-wide resources
 * and have no per-project equivalent. The harness guidance sweep is no longer
 * global: it is a project-scoped job owned by the harness project itself (see
 * scoped-autonomy.ts). Project-domain autonomy (quality, tech debt, evolution
 * review, self-improvement, error triage) likewise runs per-project.
 */
export const AUTONOMY_JOB_HANDLERS: Record<string, AutonomyJobHandler> = {
  "source-issue-poll": root => runSourcePoll(root),
  "linked-issue-sync": root => reconcileLinkedIssues(root),
  "merge-status-sweep": runMergeStatusSweep,
  "worktree-cleanup-sweep": runWorktreeCleanupSweep,
  "workflow-reconcile-sweep": runWorkflowReconcileSweep,
  "clickup-ticket-sync": runClickUpTicketSync
};
