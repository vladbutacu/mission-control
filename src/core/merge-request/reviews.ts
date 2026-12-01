import type { HarnessTask } from "../types.ts";
import { resolveMergeRequestAuth, resolveRemoteRepo, hostToProviderId, createMergeRequestProvider } from "./resolve.ts";
import { parseMergeRequestUrl } from "./status.ts";
import type {
  ForgeReviewRecord,
  MergeRequestProviderId,
  MergeRequestReviewSnapshot
} from "./types.ts";
import type { ConnectorVault } from "../../connectors/vault/types.ts";

type FetchLike = typeof fetch;

export async function getMergeRequestReviewSnapshot(options: {
  root: string;
  repoPath: string;
  url?: string;
  provider: MergeRequestProviderId;
  number: number;
  fetchImpl?: FetchLike;
  vault?: ConnectorVault;
}): Promise<MergeRequestReviewSnapshot> {
  const repo = options.url ? parseMergeRequestUrl(options.url) : await resolveRemoteRepo(options.repoPath);
  if (!repo) throw new Error("Could not resolve merge request repository identity.");
  const providerId = hostToProviderId(repo.host);
  if (providerId !== options.provider) throw new Error("Merge request provider does not match its repository URL.");
  const token = await resolveMergeRequestAuth(options.root, providerId, {
    ...(options.vault !== undefined ? { vault: options.vault } : {})
  });
  const provider = createMergeRequestProvider(providerId, options.fetchImpl);
  return provider.getReviewSnapshot({ repo, number: options.number }, token);
}

function verifiedChecks(checks: string | undefined): boolean {
  return Boolean(
    checks?.startsWith("Mechanical checks passed") &&
    !checks.includes("Nothing was validated") &&
    !checks.includes("Skipped (tooling unavailable)")
  );
}

export function hasVerifiedReviewForRevision(
  task: Pick<HarnessTask, "validatedAuthorRevision" | "automatedReviewRevision">,
  revision: string | null
): boolean {
  const author = task.validatedAuthorRevision;
  const review = task.automatedReviewRevision;
  return Boolean(revision && author?.revision === revision && review?.revision === revision &&
    review.decision === "approved" && verifiedChecks(author.checks));
}

export function classifyForgeReview(
  task: Pick<HarnessTask, "validatedAuthorRevision" | "automatedReviewRevision">,
  snapshot: MergeRequestReviewSnapshot
): ForgeReviewRecord {
  const checkedAt = snapshot.checkedAt;
  const base: ForgeReviewRecord = {
    provider: snapshot.provider,
    number: snapshot.number,
    url: snapshot.url,
    status: "not_ready",
    headRevision: snapshot.headRevision,
    draft: snapshot.draft,
    checkedAt
  };
  const head = snapshot.headRevision;
  const author = task.validatedAuthorRevision;
  const automatedReview = task.automatedReviewRevision;
  const exactChangesRequest = snapshot.reviews.find(
    (review) => review.state === "changes_requested" && review.revision === head && review.id
  );
  if (exactChangesRequest) {
    return {
      ...base,
      status: "changes_requested",
      changesRequested: {
        reviewId: exactChangesRequest.id!,
        reviewerIds: [exactChangesRequest.reviewerId],
        revision: head,
        revisionAttested: true,
        observedAt: checkedAt,
        ...(exactChangesRequest.body ? { body: exactChangesRequest.body } : {})
      }
    };
  }
  if (snapshot.changesRequested) {
    const unrevisioned = snapshot.reviews.filter((review) => review.state === "changes_requested");
    const stale = head ? unrevisioned.filter((review) => review.revision && review.revision !== head) : [];
    return {
      ...base,
      status: stale.length && stale.length === unrevisioned.length
        ? "changes_requested_stale"
        : "changes_requested_unverified",
      changesRequested: {
        reviewerIds: [...new Set(unrevisioned.map((review) => review.reviewerId))],
        revision: stale.length && stale.length === unrevisioned.length ? stale[0]?.revision ?? null : null,
        revisionAttested: Boolean(stale.length && stale.length === unrevisioned.length),
        observedAt: checkedAt
      }
    };
  }
  if (snapshot.state === "open" && !snapshot.draft && hasVerifiedReviewForRevision(task, head)) {
    return {
      ...base,
      status: "ready",
      readiness: {
        revision: head!,
        validatedRunId: author!.runId,
        automatedReviewRunId: automatedReview!.runId,
        verifiedAt: checkedAt
      }
    };
  }
  return base;
}
