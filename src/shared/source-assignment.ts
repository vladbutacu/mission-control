export type PlacementReason = "unmatched" | "ambiguous" | "paused" | "missing" | "conflict" | "permissions" | "membership" | "changed";

export interface AssignmentGroup {
  id: string;
  connectionId: string;
  provider: "github" | "gitlab" | "clickup";
  account: string;
  source: string;
  reason: PlacementReason;
  repairProjectId?: string;
  count: number;
  signals: number;
  examples: string[];
  deferred: boolean;
}

export interface AssignmentPreview {
  name: string;
  repoPath: string;
  revision: string;
  count: number;
  signals: number;
}
