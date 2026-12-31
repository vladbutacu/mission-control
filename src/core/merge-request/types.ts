import type { RepoHost } from "../../connectors/repo-bind.ts";

export type MergeRequestProviderId = "github" | "gitlab";

export interface RemoteRepoIdentity {
  host: RepoHost;
  slug: string;
}

export interface MergeRequestInput {
  repo: RemoteRepoIdentity;
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
}

export interface MergeRequestResult {
  url: string;
  number: number;
  provider: MergeRequestProviderId;
  /** False when returning an existing open MR/PR for the branch. */
  created: boolean;
}

export interface MergeRequestReadyInput {
  repo: RemoteRepoIdentity;
  number: number;
  expectedHeadRevision?: string;
  expectedUrl?: string;
  includeUnattestedApprovals?: boolean;
  onlyOpenReviews?: boolean;
}

export type MergeRequestReviewState = "approved" | "changes_requested";

export interface MergeRequestHumanReview {
  /** Forge review ID when the provider exposes one. */
  id: string | null;
  reviewerId: string;
  state: MergeRequestReviewState;
  /** SHA reviewed by the human, or null when the provider does not expose it. */
  revision: string | null;
  submittedAt?: string;
  body?: string;
}

export interface MergeRequestReviewSnapshot {
  targetBranch?: string;
  mergeRevision?: string;
  mergedAt?: string;
  provider: MergeRequestProviderId;
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  headRevision: string | null;
  reviews: MergeRequestHumanReview[];
  changesRequested: boolean;
  checkedAt: string;
}

export interface ForgeReviewRecord {
  provider: MergeRequestProviderId;
  number: number;
  url: string;
  status: "ready" | "changes_requested" | "changes_requested_stale" | "changes_requested_unverified" | "not_ready" | "unknown";
  headRevision: string | null;
  draft: boolean | null;
  checkedAt: string;
  lastError?: string;
  /** An operator observation must not defer the daemon review poll. */
  observedOnly?: boolean;
  lastProcessedReviewId?: string;
  processedReviewIds?: string[];
  readiness?: {
    revision: string;
    validatedRunId: string;
    automatedReviewRunId: string;
    verifiedAt: string;
  };
  changesRequested?: {
    reviewId?: string;
    reviewerIds: string[];
    revision: string | null;
    revisionAttested: boolean;
    observedAt: string;
    body?: string;
  };
}

export interface MergeRequestProvider {
  id: MergeRequestProviderId;
  createMergeRequest(input: MergeRequestInput, token: string): Promise<MergeRequestResult>;
  /**
   * Remove the draft flag from an already-open MR/PR. Called only at the final
   * handoff after review acceptance, never at creation time. No-op when the
   * MR/PR is already ready so the call is idempotent.
   */
  markReady(input: MergeRequestReadyInput, token: string): Promise<void>;
  getReviewSnapshot(input: MergeRequestReadyInput, token: string): Promise<MergeRequestReviewSnapshot>;
}
