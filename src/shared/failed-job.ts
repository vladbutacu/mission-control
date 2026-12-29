export type FailedJobTarget = { jobId: string; projectId?: string };

export type FailedJobInspection = {
  action: "run" | "review" | "running" | "paused" | "none";
  reason: string;
  time?: string;
  lastStatus?: "blocked" | "completed";
  reviewId?: string;
  run?: { id: string; startedAt: string; artifacts: string[]; reason?: string };
  history: { reason: string; runId?: string }[];
  correction?: "project" | "agents";
};
