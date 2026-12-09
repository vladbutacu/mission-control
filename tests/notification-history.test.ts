import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, updateTask } from "../src/core/tasks/tasks.ts";
import { artifactHandoffForRun, acknowledgeFinalArtifact } from "../src/core/tasks/final-artifacts.ts";
import { recordForgeReviewSnapshot } from "../src/core/tasks/forge-review.ts";
import { flushReviewTaskTransitions, listReviewInbox, queueReviewTaskTransition } from "../src/core/tasks/review-inbox.ts";
import { updateJsonFileWithCommit, writeJsonFile } from "../src/core/infra/fs.ts";
import type { HarnessRun, HarnessTask } from "../src/core/types.ts";
import type { MergeRequestReviewSnapshot } from "../src/core/merge-request/types.ts";
import { createServer } from "../src/server/app.ts";
import { processNextApprovedTask } from "../src/daemon/processor.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";

describe("durable review inbox", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-review-inbox-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => rm(root, { recursive: true, force: true }));

  it("captures plan, forge, and artifact requests while the UI is closed and keeps them after restart and resolution", async () => {
    const planTask = await createTask(root, {
      title: "Review the plan",
      description: "Plan a small change.",
      workflowId: "code-feature",
      source: "manual",
      reviewPreference: "plan_and_final"
    });
    const runner = new DeterministicAgentRunner("codex");
    runner.setReplies(["<proposed_plan>\n# Plan\nKeep review history.\n## Acceptance Criteria\nPersist requests.\n## Verification\nThe inbox test passes.\n## Risks\nNone.\n## Reproduction\nClose the browser.\n## Root Cause\nNo durable record.\n## Evidence\nThe server transition is persisted.\n## Affected Surface\nHome.\n## Test Strategy\nRead after restart.\n## Confidence\nhigh\n</proposed_plan>"]);
    await processNextApprovedTask(root, { runner, wait: true });
    expect((await listReviewInbox(root)).entries).toEqual([]);
    const reviewerRunner = new DeterministicAgentRunner("claude");
    reviewerRunner.setReplies(['{"decision":"approve","summary":"Plan checked.","comments":[]}']);
    await processNextApprovedTask(root, { reviewerRunner, wait: true });

    const forgeTask = await createTask(root, {
      title: "Review the pull request",
      description: "Check the current revision.",
      workflowId: "code-feature",
      source: "manual"
    });
    await updateTask(root, forgeTask.id, (current) => ({
      ...current,
      mergeRequest: { provider: "github", url: "https://github.com/acme/app/pull/42", number: 42 },
      validatedAuthorRevision: { branch: "feature/task", revision: "revision-2", checks: "Mechanical checks passed (lint).", runId: "author-2" },
      automatedReviewRevision: { revision: "revision-2", runId: "review-2", decision: "approved" }
    }));
    const snapshot: MergeRequestReviewSnapshot = {
      provider: "github", number: 42, url: "https://github.com/acme/app/pull/42", state: "open", draft: false,
      headRevision: "revision-2", reviews: [], changesRequested: false, checkedAt: "2026-12-01T10:00:00.000Z"
    };
    await recordForgeReviewSnapshot(root, forgeTask.id, snapshot);

    const artifactTask = await createTask(root, {
      title: "Review the deliverable",
      description: "Prepare a document.",
      workflowId: "data-analysis",
      source: "manual"
    });
    const artifactRun: HarnessRun = {
      id: "artifact-run-1", taskId: artifactTask.id, taskTitle: artifactTask.title, agent: "codex", status: "completed",
      startedAt: "2026-12-01T09:00:00.000Z", completedAt: "2026-12-01T09:01:00.000Z", artifacts: [], stepId: "analysis",
      stepArtifact: { file: "summary.md", completedAt: "2026-12-01T09:01:00.000Z" }
    };
    const handoff = artifactHandoffForRun(artifactTask, artifactRun, "analysis", "2026-12-01T09:01:00.000Z");
    if (!handoff) throw new Error("Expected a final artifact handoff.");
    await updateTask(root, artifactTask.id, (current) => ({
      ...current,
      resolution: "completed",
      completedAt: "2026-12-01T09:01:00.000Z",
      artifactHandoff: handoff
    }));

    const firstServer = createServer({ root, testMode: true });
    const first = { body: await listReviewInbox(root) };
    expect(first.body.unreadCount).toBe(3);
    expect(first.body.entries.find((entry: { id: string }) => entry.id === `${planTask.id}:plan:1`))
      .toMatchObject({ kind: "plan", taskId: planTask.id, outcome: "pending" });
    expect(first.body.entries.find((entry: { id: string }) => entry.id === `${forgeTask.id}:forge:revision-2`))
      .toMatchObject({ kind: "forge", taskId: forgeTask.id, outcome: "pending" });
    expect(first.body.entries.find((entry: { id: string }) => entry.id === `${artifactTask.id}:artifact:1`))
      .toMatchObject({ kind: "artifact", taskId: artifactTask.id, outcome: "pending" });
    expect(first.body.entries.map((entry: { id: string }) => entry.id)).toEqual([
      `${planTask.id}:plan:1`, `${forgeTask.id}:forge:revision-2`, `${artifactTask.id}:artifact:1`
    ]);

    const firstPage = { body: await listReviewInbox(root, { pageSize: 2 }) };
    expect(firstPage.body.entries).toHaveLength(2);
    expect(firstPage.body.nextCursor).toEqual(expect.any(String));
    const secondPage = { body: await listReviewInbox(root, { pageSize: 2, cursor: firstPage.body.nextCursor! }) };
    expect(secondPage.body.entries).toHaveLength(1);
    expect([...firstPage.body.entries, ...secondPage.body.entries].map((entry) => entry.id)).toHaveLength(3);

    expect((await request(firstServer).get("/api/state").expect(200)).body.tasks.find((task: HarnessTask) => task.id === planTask.id)
      .workflowRun.planDecision.status).toBe("pending");

    await acknowledgeFinalArtifact(root, artifactTask.id, 1);
    const restartedServer = createServer({ root, testMode: true });
    const afterRestart = { body: await listReviewInbox(root) };
    expect(afterRestart.body.entries.find((entry: { id: string }) => entry.id === `${planTask.id}:plan:1`))
      .toMatchObject({ outcome: "pending", taskExists: true });
    expect(afterRestart.body.entries.find((entry: { id: string }) => entry.id === `${artifactTask.id}:artifact:1`))
      .toMatchObject({ outcome: "resolved", taskExists: true });

    await request(restartedServer).post("/api/tasks/delete").send({ ids: [forgeTask.id] }).expect(200);
    const afterDelete = { body: await listReviewInbox(root) };
    expect(afterDelete.body.entries.find((entry: { id: string }) => entry.id === `${forgeTask.id}:forge:revision-2`))
      .toMatchObject({ taskExists: false, taskTitle: "Review the pull request" });
  });

  it.each([1, 2, 3])("pages every equal-time request once when ids differ in case, with _ or non-ASCII, page size %i", async (pageSize) => {
    const ids = ["a", "B", "b", "A", "a_b", "aB", "é", "z"];
    const events = ids.map((id) => ({
      id, eventTime: "2026-12-01T10:00:00.000Z", actor: "system", taskId: "gone", taskTitle: "Gone", summary: id,
      kind: "plan", action: "review_requested", outcome: "pending"
    }));
    await writeFile(path.join(root, "data", "state", "history-events.json"), `${JSON.stringify({ version: 1, events })}\n`);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listReviewInbox(root, { pageSize, ...(cursor ? { cursor } : {}) });
      seen.push(...page.entries.map(({ id }) => id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual([...ids].sort().reverse());
  });

  it("deduplicates concurrent observations of the same review version", async () => {
    const task = await createTask(root, {
      title: "Concurrent review",
      description: "Observe this plan twice.",
      workflowId: "code-feature",
      source: "manual"
    });
    const markPending = () => updateTask(root, task.id, (current) => ({
      ...current,
      workflowRun: {
        ...current.workflowRun!,
        planDecision: {
          version: 1, policyRevision: 1, status: "pending", createdAt: "2026-12-01T10:00:00.000Z",
          reason: "Review the plan", openDecision: null
        }
      }
    }));

    await Promise.all([markPending(), markPending()]);

    const inbox = await listReviewInbox(root);
    expect(inbox.totalCount).toBe(1);
    expect(inbox.entries[0]).toMatchObject({ id: `${task.id}:plan:1`, outcome: "pending" });

    await updateTask(root, task.id, (current) => ({
      ...current,
      workflowRun: {
        ...current.workflowRun!,
        planDecision: {
          version: 2, policyRevision: 2, status: "pending", createdAt: "2026-12-01T11:00:00.000Z",
          reason: "Review the revised plan", openDecision: null
        }
      }
    }));
    const revised = await listReviewInbox(root);
    expect(revised.totalCount).toBe(2);
    expect(revised.entries).toMatchObject([
      { id: `${task.id}:plan:2`, outcome: "pending" },
      { id: `${task.id}:plan:1`, outcome: "resolved" }
    ]);
  });

  it("backfills an outstanding request from an upgraded task store once", async () => {
    const task = await createTask(root, {
      title: "Legacy pending review",
      description: "This request predates inbox storage.",
      workflowId: "code-feature",
      source: "manual"
    });
    const legacyTask: HarnessTask = {
      ...task,
      workflowRun: {
        ...task.workflowRun!,
        planDecision: {
          version: 4, policyRevision: 1, status: "pending", createdAt: "2026-11-30T10:00:00.000Z",
          reason: "Review the plan", openDecision: null
        }
      }
    };
    await writeJsonFile(root, "data/state/tasks.json", [legacyTask]);

    const first = { body: await listReviewInbox(root) };
    const second = { body: await listReviewInbox(root) };

    expect(first.body).toMatchObject({ totalCount: 1, unreadCount: 1 });
    expect(second.body).toMatchObject({ totalCount: 1, unreadCount: 1 });
    expect(second.body.entries[0]).toMatchObject({ id: `${task.id}:plan:4`, outcome: "pending" });
  });

  it("serializes inbox reconciliation behind an in-flight task commit", async () => {
    const task = await createTask(root, {
      title: "In-flight review",
      description: "The inbox reader waits for the task commit.",
      workflowId: "code-feature",
      source: "manual"
    });
    let queued!: () => void;
    let commit!: () => void;
    const queuedTransition = new Promise<void>((resolve) => { queued = resolve; });
    const commitGate = new Promise<void>((resolve) => { commit = resolve; });
    const write = updateJsonFileWithCommit<HarnessTask[]>(
      root,
      "data/state/tasks.json",
      [],
      async (tasks) => {
        const previous = tasks.find((current) => current.id === task.id)!;
        const next: HarnessTask = {
          ...previous,
          workflowRun: {
            ...previous.workflowRun!,
            planDecision: {
              version: 1, policyRevision: 1, status: "pending", createdAt: "2026-12-01T10:00:00.000Z",
              reason: "Review the plan", openDecision: null
            }
          }
        };
        await queueReviewTaskTransition(root, previous, next);
        queued();
        await commitGate;
        return tasks.map((current) => current.id === next.id ? next : current);
      },
      (tasks) => flushReviewTaskTransitions(root, tasks)
    );
    await queuedTransition;

    let readerFinished = false;
    const reader = listReviewInbox(root).then((snapshot) => {
      readerFinished = true;
      return snapshot;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(readerFinished).toBe(false);
    commit();
    await write;
    const inbox = await reader;
    expect(inbox.entries).toMatchObject([{ id: `${task.id}:plan:1`, outcome: "pending" }]);
  });

  it("does not archive a queued request when its task write did not commit", async () => {
    const task = await createTask(root, {
      title: "Uncommitted review",
      description: "A failed task write leaves no request behind.",
      workflowId: "code-feature",
      source: "manual"
    });
    const next: HarnessTask = {
      ...task,
      workflowRun: {
        ...task.workflowRun!,
        planDecision: {
          version: 1, policyRevision: 1, status: "pending", createdAt: "2026-12-01T10:00:00.000Z",
          reason: "Review the plan", openDecision: null
        }
      }
    };
    await queueReviewTaskTransition(root, task, next);

    expect((await listReviewInbox(root)).totalCount).toBe(0);
    await updateTask(root, task.id, () => next);
    expect(await listReviewInbox(root)).toMatchObject({
      totalCount: 1,
      entries: [{ id: `${task.id}:plan:1`, outcome: "pending" }]
    });
  });

  it("recovers a committed request before its first post-restart resolution", async () => {
    const task = await createTask(root, {
      title: "Crash-boundary review",
      description: "The task commit completed before inbox archival.",
      workflowId: "code-feature",
      source: "manual"
    });
    const pending: HarnessTask = {
      ...task,
      workflowRun: {
        ...task.workflowRun!,
        planDecision: {
          version: 1, policyRevision: 1, status: "pending", createdAt: "2026-12-01T10:00:00.000Z",
          reason: "Review the plan", openDecision: null
        }
      }
    };

    await updateJsonFileWithCommit<HarnessTask[]>(
      root,
      "data/state/tasks.json",
      [],
      async (tasks) => {
        const previous = tasks.find((current) => current.id === task.id)!;
        await queueReviewTaskTransition(root, previous, pending);
        return tasks.map((current) => current.id === task.id ? pending : current);
      },
      async () => undefined
    );

    await updateTask(root, task.id, (current) => ({
      ...current,
      workflowRun: {
        ...current.workflowRun!,
        planDecision: { ...current.workflowRun!.planDecision!, status: "approved", resolvedAt: "2026-12-01T10:01:00.000Z" }
      }
    }));

    expect(await listReviewInbox(root)).toMatchObject({
      totalCount: 1,
      entries: [{ id: `${task.id}:plan:1`, outcome: "resolved" }]
    });
  });
});
