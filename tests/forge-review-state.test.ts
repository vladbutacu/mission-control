import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { observeForgeReview, recordForgeReviewSnapshot, refreshTaskForgeReview } from "../src/core/tasks/forge-review.ts";
import type { HarnessTask } from "../src/core/types.ts";
import type { MergeRequestReviewSnapshot } from "../src/core/merge-request/types.ts";

function snapshot(overrides: Partial<MergeRequestReviewSnapshot> = {}): MergeRequestReviewSnapshot {
  return {
    provider: "github",
    number: 42,
    url: "https://github.com/acme/app/pull/42",
    state: "open",
    draft: false,
    headRevision: "revision-2",
    reviews: [],
    changesRequested: false,
    checkedAt: "2026-11-30T12:00:00.000Z",
    ...overrides
  };
}

describe("forge review task state", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-forge-review-"));
    await ensureHarnessRepository(root);
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  async function readyTask(): Promise<HarnessTask> {
    const task = await createTask(root, { title: "Forge review", description: "desc", workflowId: "code-feature", source: "manual" });
    return updateTask(root, task.id, (current) => ({
      ...current,
      mergeRequest: { provider: "github", url: "https://github.com/acme/app/pull/42", number: 42 },
      validatedAuthorRevision: { branch: "feature/task", revision: "revision-2", checks: "Mechanical checks passed (lint).", runId: "author-2" },
      automatedReviewRevision: { revision: "revision-2", runId: "review-2", decision: "approved" }
    }));
  }

  it("persists ready attention only for a verified current revision", async () => {
    const task = await readyTask();
    await recordForgeReviewSnapshot(root, task.id, snapshot());

    expect((await getTask(root, task.id))?.forgeReview).toMatchObject({
      status: "ready",
      headRevision: "revision-2",
      readiness: { revision: "revision-2", validatedRunId: "author-2", automatedReviewRunId: "review-2" }
    });
  });

  it("skips a previously merged pull request and ignores a late review response", async () => {
    const task = await readyTask();
    const merged = await updateTask(root, task.id, (current) => ({
      ...current, repoPath: root, resolution: "completed",
      mergeRequest: { ...current.mergeRequest!, state: "merged" }
    }));
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(refreshTaskForgeReview(root, merged, { fetchImpl, force: true })).resolves.toMatchObject({
      status: "skipped"
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    await recordForgeReviewSnapshot(root, task.id, snapshot());
    expect(await getTask(root, task.id)).toEqual(merged);
  });

  it("observes requested changes without routing or starting work on a manual refresh", async () => {
    const task = await readyTask();
    const request = snapshot({
      reviews: [{ id: "review-manual", reviewerId: "reviewer-1", state: "changes_requested", revision: "revision-2", body: "Fix the edge case." }],
      changesRequested: true
    });
    await updateTask(root, task.id, current => ({ ...current, forgeReview: observeForgeReview(current, request, request.checkedAt) }));
    const stored = await getTask(root, task.id);
    expect(stored?.forgeReview?.status).toBe("changes_requested");
    expect(stored?.forgeReview?.processedReviewIds).toBeUndefined();
    expect(stored?.workflowRun).toEqual(task.workflowRun);
    expect(stored?.messages).toEqual(task.messages);
    expect(stored?.steeringCommands).toEqual(task.steeringCommands);
  });

  it("ignores an older daemon response after an operator observed newer feedback", async () => {
    const task = await readyTask();
    await updateTask(root, task.id, current => ({ ...current, forgeReview: observeForgeReview(current, snapshot(), snapshot().checkedAt) }));
    const saved = await recordForgeReviewSnapshot(root, task.id, snapshot({
      reviews: [{ id: "obsolete", reviewerId: "reviewer", state: "changes_requested", revision: "revision-2" }],
      changesRequested: true
    }), { startedAt: "2026-11-30T11:59:59.000Z" });
    expect(saved.forgeReview?.status).toBe("ready");
    expect(saved.workflowRun).toEqual(task.workflowRun);
  });

  it("routes an exact human changes request through the daemon queue once", async () => {
    const task = await readyTask();
    await updateTask(root, task.id, (current) => ({
      ...current,
      resolution: "completed",
      completedAt: "2026-11-30T11:00:00.000Z"
    }));
    const request = snapshot({
      reviews: [{ id: "review-51", reviewerId: "reviewer-1", state: "changes_requested", revision: "revision-2", body: "Cover the empty result." }],
      changesRequested: true
    });

    await recordForgeReviewSnapshot(root, task.id, request);
    const routed = await getTask(root, task.id);
    expect(routed).toMatchObject({
      workflowRun: { currentStepId: "implement" },
      forgeReview: { status: "changes_requested", lastProcessedReviewId: "review-51", processedReviewIds: ["review-51"] }
    });
    expect(routed?.resolution).toBeUndefined();
    expect(routed?.messages.filter((message) => message.body.includes("Cover the empty result.")).length).toBe(1);
    expect(routed?.steeringCommands).toEqual([
      expect.objectContaining({ actor: "forge", text: "Cover the empty result.", status: "queued",
        targetRunId: "author-2", stepId: "implement" })
    ]);

    await recordForgeReviewSnapshot(root, task.id, request);
    const repeated = await getTask(root, task.id);
    expect(repeated?.forgeReview?.processedReviewIds).toEqual(["review-51"]);
    expect(repeated?.messages.filter((message) => message.body.includes("Cover the empty result.")).length).toBe(1);
    expect(repeated?.steeringCommands).toEqual(routed?.steeringCommands);
  });

  it("does not route stale-revision reviews or override a manual pause", async () => {
    const task = await readyTask();
    await updateTask(root, task.id, (current) => ({ ...current, pausedAt: "2026-11-30T11:00:00.000Z" }));
    const request = snapshot({
      headRevision: "revision-3",
      reviews: [{ id: "review-old", reviewerId: "reviewer-1", state: "changes_requested", revision: "revision-2" }],
      changesRequested: true
    });

    await recordForgeReviewSnapshot(root, task.id, request);
    const stored = await getTask(root, task.id);
    expect(stored?.workflowRun?.currentStepId).toBe(task.workflowRun?.currentStepId);
    expect(stored?.pausedAt).toBe("2026-11-30T11:00:00.000Z");
    expect(stored?.forgeReview?.status).toBe("changes_requested_stale");
    expect(stored?.forgeReview?.processedReviewIds).toBeUndefined();
  });

  it("keeps exact feedback pending during a manual pause and queues it after resume", async () => {
    const task = await readyTask();
    await updateTask(root, task.id, (current) => ({ ...current, pausedAt: "2026-11-30T11:00:00.000Z" }));
    const request = snapshot({
      reviews: [{ id: "review-paused", reviewerId: "reviewer-1", state: "changes_requested", revision: "revision-2", body: "Preserve the previous response." }],
      changesRequested: true
    });

    await recordForgeReviewSnapshot(root, task.id, request);
    expect((await getTask(root, task.id))?.forgeReview?.processedReviewIds).toBeUndefined();
    await updateTask(root, task.id, (current) => {
      const { pausedAt: _paused, ...rest } = current;
      return rest;
    });
    await recordForgeReviewSnapshot(root, task.id, request);

    const resumed = await getTask(root, task.id);
    expect(resumed?.workflowRun?.currentStepId).toBe("implement");
    expect(resumed?.forgeReview?.processedReviewIds).toEqual(["review-paused"]);
    expect(resumed?.messages.some((message) => message.body.includes("Preserve the previous response."))).toBe(true);
  });
});
