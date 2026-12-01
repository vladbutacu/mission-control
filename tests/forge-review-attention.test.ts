import { attentionSections, forgeReviewSection } from "../src/ui/features/home/selectors.ts";
import type { HarnessTask } from "../src/ui/app/types.ts";

function task(id: string, extra: Record<string, unknown> = {}): HarnessTask {
  return {
    id,
    title: id,
    description: "",
    agent: "codex",
    source: "manual",
    links: [],
    targets: [],
    messages: [],
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    ...extra
  } as HarnessTask;
}

describe("review attention", () => {
  it("keeps versioned plan decisions and verified forge attention visible ahead of merge attention", () => {
    const plan = task("plan", {
      workflowRun: {
        workflowId: "code-feature",
        currentStepId: "plan_gate",
        completedSteps: ["plan"],
        stepApprovals: {},
        planDecision: { version: 3, policyRevision: 1, status: "pending", createdAt: "2026-11-30T00:00:00.000Z", reason: "Review the plan", openDecision: null },
        planArtifacts: [{ version: 3, content: "Plan v3", runId: "run-3", stepId: "plan", createdAt: "2026-11-30T00:00:00.000Z", references: [] }]
      }
    });
    const ready = task("ready", {
      mergeRequest: { provider: "github", url: "https://github.com/acme/app/pull/42", number: 42, state: "open" },
      forgeReview: {
        status: "ready",
        provider: "github",
        number: 42,
        url: "https://github.com/acme/app/pull/42",
        headRevision: "revision-2",
        draft: false,
        checkedAt: "2026-11-30T00:00:00.000Z",
        readiness: { revision: "revision-2", validatedRunId: "author-2", automatedReviewRunId: "review-2", verifiedAt: "2026-11-30T00:00:00.000Z" }
      }
    });
    const merge = task("merge", {
      mergeRequest: { provider: "github", url: "https://github.com/acme/app/pull/43", number: 43, state: "open" }
    });

    const sections = attentionSections([plan, ready, merge]);

    expect(sections.map((section) => section.id)).toEqual(["plan_review", "forge_review", "merge"]);
    expect(sections[0]?.tasks[0]).toMatchObject({ id: "plan", workflowRun: { planDecision: { version: 3 } } });
    expect(sections[1]?.tasks.map((entry) => entry.id)).toEqual(["ready"]);
  });

  it("surfaces unverified GitLab changes requests as attention without calling them current-revision reviews", () => {
    const taskWithRequest = task("gitlab", {
      mergeRequest: { provider: "gitlab", url: "https://gitlab.com/acme/app/-/merge_requests/8", number: 8, state: "open" },
      forgeReview: {
        status: "changes_requested_unverified",
        provider: "gitlab",
        number: 8,
        url: "https://gitlab.com/acme/app/-/merge_requests/8",
        headRevision: "revision-4",
        draft: false,
        checkedAt: "2026-11-30T00:00:00.000Z",
        changesRequested: { reviewerIds: ["gid://gitlab/User/17"], revision: null, revisionAttested: false, observedAt: "2026-11-30T00:00:00.000Z" }
      }
    });

    expect(attentionSections([taskWithRequest])).toMatchObject([
      { id: "forge_review", tasks: [{ id: "gitlab" }] }
    ]);
  });

  it("keeps stale and unverifiable forge states actionable without reporting a ready PR", () => {
    const stale = task("stale", { forgeReview: {
      provider: "github", number: 44, url: "https://github.com/acme/app/pull/44", status: "changes_requested_stale",
      headRevision: "revision-3", draft: false, checkedAt: "2026-11-30T00:00:00.000Z"
    } });
    const unknown = task("unknown", { forgeReview: {
      provider: "github", number: 45, url: "https://github.com/acme/app/pull/45", status: "unknown",
      headRevision: "revision-1", draft: null, checkedAt: "2026-11-30T00:00:00.000Z", lastError: "Auth expired"
    } });

    expect(attentionSections([stale, unknown]).map((section) => section.tasks.map((entry) => entry.id))).toEqual([[
      "stale", "unknown"
    ]]);
  });
  it("keeps historical forge state out of attention", () => {
    const mergeRequest = { provider: "github", url: "https://github.com/acme/app/pull/42", number: 42 };
    const forgeReview = { ...mergeRequest, status: "unknown", checkedAt: "2026-11-30T00:00:00.000Z" };
    const merged = task("merged", {
      projectId: "one", resolution: "completed", mergeRequest: { ...mergeRequest, state: "merged" }, forgeReview
    });
    const first = task("first", { projectId: "one", mergeRequest, forgeReview });
    const second = task("second", { projectId: "two", mergeRequest, forgeReview });
    const third = task("third", { projectId: "one", mergeRequest, forgeReview });
    const list = [merged, first, second, third];
    expect(attentionSections(list).flatMap((section) => section.tasks.map((entry) => entry.id))).toEqual([
      "first", "second", "third"
    ]);
  });
  it("keeps a forge review visible on the project even when Home prioritizes a pending plan", () => {
    const planned = task("planned", {
      workflowRun: { planDecision: { status: "pending" } },
      mergeRequest: { state: "open" },
      forgeReview: { status: "ready" }
    });
    expect(attentionSections([planned]).map((section) => section.id)).toEqual(["plan_review"]);
    expect(forgeReviewSection([planned]).tasks).toEqual([planned]);
  });
});
