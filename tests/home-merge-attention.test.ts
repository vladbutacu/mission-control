import { reviewRequestsForTask } from "../src/core/tasks/review-identity.ts";
import {
  attentionSections,
  awaitingMergeTasks,
  attentionFor,
  mergeAttentionState,
  needsYouCount
} from "../src/ui/features/home/selectors.ts";
import type { HarnessTask } from "../src/ui/app/types.ts";

function task(id: string, overrides: Partial<HarnessTask> = {}): HarnessTask {
  return {
    id,
    title: `Task ${id}`,
    description: "",
    agent: "grok",
    source: "manual",
    links: [],
    targets: [],
    messages: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

describe("home awaiting-merge data mapping", () => {
  it("surfaces open and closed-without-merge MRs, excludes merged and MR-less work", () => {
    const open = task("open", {
      mergeRequest: { provider: "github", url: "https://github.com/acme/r/pull/1", number: 1, state: "open" }
    });
    const closed = task("closed", {
      mergeRequest: { provider: "gitlab", url: "https://gitlab.com/g/p/-/merge_requests/2", number: 2, state: "closed" }
    });
    const merged = task("merged", {
      resolution: "completed",
      completedAt: "2026-01-02T00:00:00.000Z",
      mergeRequest: {
        provider: "github",
        url: "https://github.com/acme/r/pull/3",
        number: 3,
        state: "merged",
        mergedAt: "2026-01-02T00:00:00.000Z"
      }
    });
    const noMr = task("none");

    const awaiting = awaitingMergeTasks([merged, noMr, open, closed]);
    expect(awaiting.map((t) => t.id)).toEqual(["closed", "open"]);
  });

  it("orders closed-without-merge before open, then by recency within each group", () => {
    const older = task("older", {
      createdAt: "2026-01-01T00:00:00.000Z",
      mergeRequest: { provider: "github", url: "u", number: 1, state: "open" }
    });
    const newer = task("newer", {
      createdAt: "2026-02-01T00:00:00.000Z",
      mergeRequest: { provider: "github", url: "u", number: 2, state: "open" }
    });
    const closed = task("closed", {
      createdAt: "2026-03-01T00:00:00.000Z",
      mergeRequest: { provider: "github", url: "u", number: 3, state: "closed" }
    });

    const awaiting = awaitingMergeTasks([older, newer, closed]);
    // Closed first; within open, newer before older (recency desc).
    expect(awaiting.map((t) => t.id)).toEqual(["closed", "newer", "older"]);
  });

  it("labels closed-without-merge distinctly from awaiting merge", () => {
    const closed = task("c", {
      mergeRequest: { provider: "github", url: "u", number: 1, state: "closed" }
    });
    const open = task("o", {
      mergeRequest: { provider: "github", url: "u", number: 2, state: "open" }
    });
    expect(mergeAttentionState(closed)).toEqual({ label: "Closed without merge", tone: "closed" });
    expect(mergeAttentionState(open)).toEqual({ label: "Awaiting merge", tone: "open" });
  });

  it("returns empty when every MR has landed", () => {
    const merged = task("m", {
      mergeRequest: { provider: "github", url: "u", number: 1, state: "merged", mergedAt: "2026-01-02T00:00:00.000Z" }
    });
    expect(awaitingMergeTasks([merged])).toEqual([]);
  });
});

describe("home attention sections", () => {
  it("retires dismissed PR plans and upstream-closed work from Needs you and review requests", () => {
    const plan = task("pr", {
      workflowRun: { planDecision: { status: "pending", version: 1 } },
      mergeRequest: { provider: "github", url: "u", number: 1, state: "open" }
    } as Partial<HarnessTask>);
    const cancelled = { ...plan, resolution: "cancelled" } as const;
    const upstreamClosed = { ...plan, id: "issue", pausedAt: plan.updatedAt,
      upstream: { provider: "github", project: "owner/repo", id: "2", url: "u", closedAt: plan.updatedAt } } as const;
    expect(attentionSections([cancelled, upstreamClosed])).toEqual([]);
    expect(awaitingMergeTasks([cancelled, upstreamClosed])).toEqual([]);
    expect(reviewRequestsForTask(cancelled)).toEqual([]);
    expect(reviewRequestsForTask(upstreamClosed)).toEqual([]);
    const completed = task("deliverable", {
      resolution: "completed", upstream: upstreamClosed.upstream,
      artifactHandoff: { version: 1, file: "summary.md", stepId: "draft", runId: "run", createdAt: plan.updatedAt, status: "pending" }
    });
    expect(attentionFor(completed)?.title).toBe("Review deliverable");
    expect(reviewRequestsForTask(completed).map(review => review.kind)).toEqual(["artifact"]);
  });

  it("assigns each task to at most one group, most urgent group first", () => {
    const merge = task("merge", {
      mergeRequest: { provider: "github", url: "u", number: 1, state: "open" },
      blockedReason: "should not win"
    });
    const blocked = task("blocked", { blockedReason: "need credentials" });
    const paused = task("paused", { pausedAt: "2026-01-02T00:00:00.000Z" });
    const plan = task("plan", { workflowRun: { planDecision: { status: "pending", version: 1 } } } as Partial<HarnessTask>);

    const sections = attentionSections([merge, paused, plan, blocked]);
    expect(sections.map((s) => s.id)).toEqual(["blocked", "plan_review", "merge", "resumable"]);
    expect(sections.map((s) => s.title)).toEqual(["Blocked", "Approve plan", "Merge", "Resume"]);
    expect(sections.find((s) => s.id === "merge")?.tasks.map((t) => t.id)).toEqual(["merge"]);
  });

  it("keeps running work out of the queue", () => {
    const running = task("run", { status: "running" } as Partial<HarnessTask>);
    const ids = attentionSections([running]).flatMap((s) => s.tasks.map((t) => t.id));
    expect(ids).not.toContain("run");
  });

  it("counts queue tickets plus open tool warnings for the top-bar chip", () => {
    const blocked = task("blocked", { blockedReason: "need credentials" });
    const paused = task("paused", { pausedAt: "2026-01-02T00:00:00.000Z" });
    expect(needsYouCount([blocked, paused], 0)).toBe(2);
    expect(needsYouCount([blocked, paused], 3)).toBe(5);
    expect(needsYouCount([], 0)).toBe(0);
  });

  it("names a ticket's group for the tasks list with the same word as its Home row", () => {
    const plan = task("plan", { workflowRun: { planDecision: { status: "pending", version: 1 } } } as Partial<HarnessTask>);
    const blocked = task("blocked", { blockedReason: "need credentials" });
    const merge = task("merge", { mergeRequest: { provider: "github", url: "u", number: 1, state: "open" } });
    expect(attentionFor(plan)).toMatchObject({ title: "Approve plan", kind: "plan" });
    expect(attentionFor(blocked)).toMatchObject({ title: "Blocked", kind: "blocked" });
    expect(attentionFor(merge)).toMatchObject({ title: "Merge", kind: "merge" });
    expect(attentionFor(task("idle"))).toBeNull();
  });
});
