export type JobReviewInspection = { status: "unavailable" } | { status: "resolved" } | {
  status: "pending" | "inaccessible";
  jobId: string;
  projectId?: string;
  scope: string;
  origin: "scheduled" | "manual" | "unknown";
  time?: string;
  evidence: "available" | "missing";
  uncertainty: string;
  nextCheck: string;
  comment?: { kind: "pickup" | "completion"; taskId: string; url?: string };
  runs: { id: string; status: string; startedAt: string; artifacts: string[] }[];
  tasks: { id: string; title: string }[];
  debt: { id: string; title: string }[];
};
