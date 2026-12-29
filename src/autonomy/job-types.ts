import path from "node:path";

export type AutonomyJobStatus = "active" | "paused";
export type AutonomyApprovalPolicy = "proposal-only" | "read-only" | "synthetic-task";
export type AutonomyRunMode = "manual" | "automatic";

export interface AutonomyJob {
  id: string;
  title: string;
  description: string;
  /** Cron-ish: "every-Nm" | "every-Nh" | "every-Nd" | "manual". */
  schedule: string;
  status: AutonomyJobStatus;
  runMode: AutonomyRunMode;
  approvalPolicy: AutonomyApprovalPolicy | "linked-ticket-sync";
  /** Agent-turn prompt for custom jobs with no built-in handler. */
  instructions?: string;
  lastRunAt?: string;
  nextRunAt?: string;
  lastSummary?: string;
  lastStatus?: "blocked" | "completed";
}

export interface AutonomyRunResult {
  jobId: string;
  status: "completed" | "blocked";
  summary: string;
  proposalsCreated: number;
  syntheticTaskId?: string;
}

export const DEFAULT_JOBS: AutonomyJob[] = [
  {
    id: "worktree-cleanup-sweep",
    title: "Worktree cleanup sweep",
    description: "Remove isolated git worktrees after their merge requests have been merged.",
    schedule: "every-1h",
    status: "active",
    runMode: "automatic",
    approvalPolicy: "read-only"
  },
  {
    id: "merge-status-sweep",
    title: "Merge status sweep",
    description:
      "Poll GitHub/GitLab for the real merge state of open MRs/PRs and complete tickets only once merged.",
    schedule: "every-1h",
    status: "active",
    runMode: "automatic",
    approvalPolicy: "read-only"
  },
  {
    id: "workflow-reconcile-sweep",
    title: "Workflow reconcile sweep",
    description:
      "Scan repo-backed tasks stuck after push on pre-review workflow steps and chain workflow advancement.",
    schedule: "every-1h",
    status: "active",
    runMode: "automatic",
    approvalPolicy: "read-only"
  },
  {
    id: "source-issue-poll",
    title: "Selected source polling",
    description: "Poll enrolled GitHub and GitLab sources for planning requests.",
    schedule: "every-5m",
    status: "active",
    runMode: "automatic",
    approvalPolicy: "synthetic-task"
  },
  {
    id: "linked-issue-sync",
    title: "Linked ticket closure",
    description: "Close completed work at its source and retire work closed upstream.",
    schedule: "every-5m",
    status: "active",
    runMode: "automatic",
    approvalPolicy: "linked-ticket-sync"
  },
  {
    id: "clickup-ticket-sync",
    title: "ClickUp ticket sync",
    description: "Poll enrolled ClickUp lists for MC tags or trusted @mc requests and mirror linked ticket updates upstream.",
    schedule: "every-5m",
    status: "paused",
    runMode: "automatic",
    approvalPolicy: "synthetic-task"
  }
];

export const STALE_GUIDANCE = [
  "A separate command-line client or server for project notes",
  "A fixed port for memory lookup",
  "Instructions to edit note files by hand"
];

export function jobsPath(root: string): string {
  return path.join(root, "data", "state", "autonomy-jobs.json");
}

export function techDebtPath(root: string): string {
  return path.join(root, "data", "state", "tech-debt.json");
}

export function autonomyRunsPath(root: string): string {
  return path.join(root, "data", "state", "autonomy-runs.json");
}

export function evolutionReviewedPath(root: string): string {
  return path.join(root, "data", "state", "evolution-reviewed.json");
}
