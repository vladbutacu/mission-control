import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { withJobClaims } from "../src/autonomy/claim-store.ts";
import { acquireClaim, enqueueClaim, markDispatched, settleClaim } from "../src/core/storage/claims.ts";
import { attemptId, jobClaimKey } from "../src/autonomy/job-identity.ts";
import { writeJsonFile } from "../src/core/infra/fs.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { listJobReviews } from "../src/autonomy/runtime.ts";

it("inspects only the selected attempt and reports an expired review without substituting another", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "job-inspection-"));
  try {
    await ensureHarnessRepository(root);
    await writeJsonFile(root, path.join(root, "data/state/projects.json"), ["one", "two"].map(id => ({ id, name: id, repoPath: root, status: "active" })));
    await withJobClaims(root, async tx => {
      for (const project of ["one", "two"]) {
        const key = jobClaimKey(`project:${project}:project-self-improvement`, "manual:request");
        await enqueueClaim(tx, key, 100);
        const lease = (await acquireClaim(tx, key, 100, 100))!;
        await markDispatched(tx, lease, 101);
        await settleClaim(tx, lease, 102, "uncertain");
      }
    });
    const reviews = await listJobReviews(root);
    const selected = reviews.find(row => row.projectId === "one")!;
    const { inspectJobDispatch } = await import("../src/autonomy/job-recovery.ts");
    const leaseOne = await inspectJobDispatch(root, {
      role: "operator", scope: "project", projectId: "one", jobId: "project-self-improvement"
    });
    const selectedRun = await createRun(root, {
      projectId: "one", taskId: "autonomy:one:project-self-improvement", taskTitle: "Review",
      agent: "claude", status: "blocked", startedAt: "2026-01-01T00:00:00Z",
      autonomyAttempt: { id: attemptId(leaseOne!), stateFileName: "one/self-improvement.json" },
      artifacts: ["prompt.md", "summary.md", "log.txt"]
    });
    await createRun(root, {
      projectId: "two", taskId: "autonomy:two:project-self-improvement", taskTitle: "Other",
      agent: "claude", status: "blocked", startedAt: "2026-01-01T00:00:00Z",
      autonomyAttempt: { id: attemptId(leaseOne!), stateFileName: "two/self-improvement.json" },
      artifacts: ["summary.md"]
    });
    const { inspectJobReview } = await import("../src/autonomy/job-review-inspection.ts");
    expect(await inspectJobReview(root, selected.id)).toMatchObject({
      status: "pending", projectId: "one", jobId: "project-self-improvement", origin: "manual",
      evidence: "missing", runs: [{ status: "blocked", artifacts: [] }]
    });
    const runDir = path.join(root, "data/runs", selectedRun.id);
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, "summary.md"), "Selected summary");
    const taskFile = path.join(root, "data/state/tasks.json");
    await writeJsonFile(root, taskFile, [
      { id: "linked", projectId: "one", title: "Linked task", runId: selectedRun.id, description: "Text", messages: [{ body: "   " }] },
      { id: "other", projectId: "two", title: "Unrelated task", runId: selectedRun.id, messages: [] }
    ]);
    const stored = await readFile(taskFile, "utf8");
    expect(await inspectJobReview(root, selected.id)).toMatchObject({
      tasks: [{ id: "linked", title: "Linked task" }],
      evidence: "available", runs: [{ id: selectedRun.id, artifacts: ["summary.md"] }]
    });
    expect(await readFile(taskFile, "utf8")).toBe(stored);
    expect(await inspectJobReview(root, "0".repeat(64))).toEqual({ status: "unavailable" });
    const { reconcileJobDispatch } = await import("../src/autonomy/job-recovery.ts");
    const target = { role: "operator", scope: "project", projectId: "one", jobId: "project-self-improvement" } as const;
    const lease = await inspectJobDispatch(root, target);
    await reconcileJobDispatch(root, target, lease!, "retry");
    expect(await inspectJobReview(root, selected.id)).toMatchObject({ status: "resolved", decision: "retry" });
    expect((await listJobReviews(root)).map(row => row.projectId)).toEqual(["two"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("reports the recorded ClickUp comment without claiming it was posted", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "clickup-review-"));
  try {
    await ensureHarnessRepository(root);
    const key = jobClaimKey("clickup-ticket-sync", "due:2026-01-01T00:00:00Z");
    let attempt = "";
    await withJobClaims(root, async tx => {
      await enqueueClaim(tx, key, 100);
      const lease = (await acquireClaim(tx, key, 100, 100))!;
      await markDispatched(tx, lease, 101);
      await settleClaim(tx, lease, 102, "uncertain");
      attempt = attemptId(lease);
    });
    const connections = path.join(root, "data/state/connectors.json");
    const account = { id: "account", providerId: "clickup", status: "connected", authMethod: "token",
      accountLabel: "Workspace", connectedAt: "2026-01-01T00:00:00Z", config: {} };
    await writeJsonFile(root, connections, { connections: [account] });
    const file = path.join(root, "data/state/clickup-sync.json");
    await writeJsonFile(root, file, {
      version: 2, partitions: [{ connectionId: "account", state: { listCursors: {}, tasks: { abc: { clickUpTaskId: "abc", harnessTaskId: "t1", listId: "l1", triggerSource: "comment" } },
      pendingComment: { attempt, clickUpTaskId: "abc", harnessTaskId: "t1", kind: "pickup" }
    } }] });
    const outbox = path.join(root, "data/state/connector-history-outbox.json");
    await writeFile(outbox, '{"version":1,"events":[]}');
    const { inspectJobReview } = await import("../src/autonomy/job-review-inspection.ts");
    const review = (await listJobReviews(root))[0]!;
    expect(await inspectJobReview(root, review.id)).toMatchObject({
      status: "pending", origin: "scheduled", time: "2026-01-01T00:00:00Z",
      comment: { kind: "pickup", taskId: "abc", url: "https://app.clickup.com/t/abc" },
      uncertainty: "The ClickUp comment may have been posted."
    });
    expect(await readFile(outbox, "utf8")).toBe('{"version":1,"events":[]}');
    await writeJsonFile(root, connections, { connections: [{ ...account, status: "disconnected" }] });
    expect(await inspectJobReview(root, review.id)).toMatchObject({ status: "inaccessible", scope: "Workspace" });
    await writeJsonFile(root, file, { listCursors: {}, tasks: {} });
    expect(await inspectJobReview(root, review.id)).toMatchObject({
      status: "pending", evidence: "missing", nextCheck: expect.stringContaining("No pending comment")
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("does not create a claims ledger when inspecting an unknown link", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "empty-review-"));
  try {
    await ensureHarnessRepository(root);
    const { inspectJobReview } = await import("../src/autonomy/job-review-inspection.ts");
    expect(await inspectJobReview(root, "0".repeat(64))).toEqual({ status: "unavailable" });
    await expect(access(path.join(root, "data/autonomy-claims"))).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});
