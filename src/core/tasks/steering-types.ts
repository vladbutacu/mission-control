import type { TrustedVerificationEvidence } from "../review/trusted-verification.ts";
export interface SteeringCommand {
  id: string;
  stepId: string;
  targetRunId: string;
  actor: "operator" | "forge" | "unknown";
  text: string;
  createdAt: string;
  status: "queued" | "sent" | "acknowledged";
  requiresPlanReview?: true;
  receipt?: {
    runId: string;
    evidence: string;
    acknowledgedAt: string;
  };
}

/** Follow-up attempts a step gets after its first run ends without the expected result. */
export const MAX_STEERING_FOLLOWUPS = 2;

export interface SteeringAttempt {
  runId: string;
  stepId: string;
  phase: "open" | "settling" | "followup" | "finished";
  followups: number;
  progressKeys?: string[];
  checkpoint?: string;
  pauseRequestedAt?: string;
  scopeChange?: string;
  repairReason?: string;
  failedCheckKey?: string;
  pressureRetryKeys?: string[];
  pressureRetryPending?: boolean;
  deferredChecks?: string[];
}

export interface AuthorAttemptBaseline {
  branch: string;
  revision: string;
  remoteRevision: string | null;
  dirty?: boolean;
  reviewedEdits?: { path: string; hash: string | null }[];
  destinationHash?: string;
}

export interface AuthorAttemptResult {
  verificationEvidence?: TrustedVerificationEvidence;
  contractProof?: { key: string; baseRevision: string };
  branch: string;
  revision: string;
  checks: string;
  localReview?: {
    destinationHash: string;
    remoteRevision: string | null;
    base?: { branch: string; revision: string };
  };
}
