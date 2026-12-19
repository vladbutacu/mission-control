import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { inspectJobDispatch, reconcileJobDispatch } from "../src/autonomy/job-recovery.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { runClickUpTicketSync } from "../src/autonomy/handlers/clickup-ticket-sync.ts";
import { listAutonomyJobs, runAutonomyJob, setAutonomyJobStatus } from "../src/autonomy/jobs.ts";
import { AUTONOMY_JOB_HANDLERS } from "../src/autonomy/registry.ts";
import { getClickUpSyncState, reconcileComment, updateClickUpSyncState } from "../src/connectors/providers/clickup-sync-state.ts";
import { saveConnection } from "../src/connectors/store.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { writeJsonFile } from "../src/core/infra/fs.ts";
import { createTask } from "../src/core/tasks/tasks.ts";
import * as autoCapture from "../src/memory/auto-capture.ts";

const target = { scope: "harness", role: "operator", jobId: "clickup-ticket-sync" } as const;

async function fixture(kind: "pickup" | "completion" | "both", post: (body: string) => Response, list?: () => void) {
  const root = await mkdtemp(join(tmpdir(), "claim-effects-"));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await rm(root, { force: true, recursive: true });
  });
  vi.spyOn(autoCapture, "captureProjectContextFromTask").mockResolvedValue(null);
  await ensureHarnessRepository(root);
  await saveConnection(root, {
    id: "conn-clickup", providerId: "clickup", status: "connected", authMethod: "token",
    accountLabel: "Synthetic", connectedAt: new Date().toISOString(),
    config: { clickup: { subscribedListIds: ["list-1"] } }
  });
  const task = await createTask(root, { title: "Test", description: "Test", source: "clickup", links: [] });
  await writeJsonFile(root, join(root, "data/state/tasks.json"), [{
    ...task, startedAt: new Date().toISOString(), ...(kind !== "pickup" ? { resolution: "completed" } : {})
  }]);
  await updateClickUpSyncState(root, state => ({
    ...state,
    tasks: { synthetic: {
      clickUpTaskId: "synthetic", harnessTaskId: task.id, listId: "list-1", triggerSource: "description",
      lastPostedStatus: "in progress", pickedUpCommentPosted: kind === "completion"
    } }
  }));

  const fetchImpl: typeof fetch = async (input, init) => {
    if (String(input).includes("/list/list-1/task")) {
      list?.();
      return Response.json({ tasks: [{ id: "synthetic", name: task.title, date_updated: "2000" }] });
    }
    if (String(input).includes("/task/synthetic/comment")) {
      if (init?.method !== "POST") return Response.json({ comments: [] });
      return post(String(init.body));
    }
    throw new Error("Unexpected synthetic request");
  };
  const id = "clickup-ticket-sync";
  const job = await setAutonomyJobStatus(root, id, "active");
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, id).mockImplementation(() =>
    runClickUpTicketSync(root, { token: "synthetic", fetchImpl, retry: { baseDelayMs: 0 } }));
  const run = () => runAutonomyJob(root, id, { requestId: randomUUID() });
  return { root, job, handler, run, scheduledRun: () => runAutonomyJob(root, id, { scheduledAt: job.nextRunAt! }) };
}

it.each(["pickup", "completion"] as const)("blocks a fresh job after a lost %s comment reply", async (kind) => {
  const accepted: string[] = [];
  const { root, job, handler, run, scheduledRun } = await fixture(kind, body => {
    accepted.push(body);
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" }) });
  });
  const first = await run();
  const next = await run();
  expect(job.runMode).toBe("automatic");
  expect(Date.parse(job.nextRunAt!)).toBeLessThanOrEqual(Date.now());
  const scheduled = await scheduledRun();
  expect(accepted).toHaveLength(1);
  expect(accepted[0]).toContain(kind === "pickup" ? "picked up this ticket" : "completed this ticket");
  expect([first.status, next.status, scheduled.status]).toEqual(["blocked", "blocked", "blocked"]);
  expect(handler).toHaveBeenCalledOnce();
  const lease = await inspectJobDispatch(root, target);
  expect(lease).toBeTruthy();
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath,
    ["--import", "tsx", "src/server/index.ts", "jobs", ...args],
    { env: { ...process.env, HOME: root, HARNESS_ROOT: root } })).stdout;
  const { token, comment } = JSON.parse(await cli("inspect", target.jobId));
  expect(comment).toMatchObject({ clickUpTaskId: "synthetic", kind });
  await cli("reconcile", target.jobId, "committed", token);
  const afterReview = await run();
  expect(accepted).toHaveLength(1);
  expect(afterReview.status).toBe("completed");
});

it("retries only the rate-limited completion after an acknowledged pickup", async () => {
  const attempts: string[] = [];
  const { run } = await fixture("both", body => {
    attempts.push(body);
    if (attempts.length === 2) return Response.json({}, { status: 429 });
    return Response.json({ id: String(attempts.length) });
  });
  expect(await run()).toMatchObject({ status: "blocked", summary: expect.stringContaining("rate limited") });
  expect((await run()).status).toBe("completed");
  expect(attempts).toEqual([
    expect.stringContaining("picked up this ticket"),
    expect.stringContaining("completed this ticket"),
    expect.stringContaining("completed this ticket")
  ]);
});

it("allows a new pickup after the operator verifies no comment was posted", async () => {
  let calls = 0;
  const { root, run } = await fixture("pickup", () => {
    if (++calls === 1) throw new TypeError("fetch failed");
    return Response.json({ id: "ack" });
  });
  expect((await run()).status).toBe("blocked");
  const lease = await inspectJobDispatch(root, target);
  expect(await reconcileJobDispatch(root, target, lease!, "retry")).toBe(true);
  expect((await run()).status).toBe("completed");
  expect((await run()).status).toBe("completed");
  expect(calls).toBe(2);
});

it("keeps a rejected comment retryable without operator review", async () => {
  let calls = 0;
  const { root, run } = await fixture("pickup", () => {
    if (++calls === 1) return Response.json({}, { status: 403 });
    return Response.json({ id: "ack" });
  });
  expect((await run()).status).toBe("blocked");
  expect(await inspectJobDispatch(root, target)).toBeFalsy();
  expect((await run()).status).toBe("completed");
  expect(calls).toBe(2);
});

it("leaves a newer attempt and a replacement task untouched during recovery", async () => {
  const { root, run } = await fixture("pickup", () => { throw new TypeError("fetch failed"); });
  expect((await run()).status).toBe("blocked");
  const pending = await getClickUpSyncState(root);
  expect(pending.pendingComment?.kind).toBe("pickup");
  await reconcileComment(root, "older-attempt", "committed");
  expect(await getClickUpSyncState(root)).toEqual(pending);
  const replacement = { ...pending.tasks["synthetic"]!, harnessTaskId: "replacement" };
  await updateClickUpSyncState(root, state => ({
    ...state, tasks: { ...state.tasks, synthetic: replacement }
  }));
  const lease = await inspectJobDispatch(root, target);
  expect(await reconcileJobDispatch(root, target, lease!, "committed")).toBe(true);
  const reviewed = await getClickUpSyncState(root);
  expect(reviewed.pendingComment).toBeUndefined();
  expect(reviewed.tasks["synthetic"]).toEqual(replacement);
});

it("reschedules after an exhausted single-account list read without reconciliation", async () => {
  let offline = true;
  const { root, scheduledRun } = await fixture("pickup", () => Response.json({ id: "ack" }), () => {
    if (offline) throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ETIMEDOUT" }) });
  });
  expect((await scheduledRun()).status).toBe("blocked");
  expect(await inspectJobDispatch(root, target)).toBeUndefined();
  offline = false;
  const due = (await listAutonomyJobs(root)).find(job => job.id === target.jobId)!.nextRunAt!;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(due));
    expect((await runAutonomyJob(root, target.jobId, { scheduledAt: due })).status).toBe("completed");
  } finally { vi.useRealTimers(); }
});

it("restores a pending comment as an uncertain job and reconciles it through the CLI", async () => {
  const { createStateBackup, restoreStateBackup } = await import("../src/core/backup/archive.ts");
  const { root, run } = await fixture("pickup", () => { throw new TypeError("fetch failed"); });
  expect((await run()).status).toBe("blocked");
  const dir = await mkdtemp(join(tmpdir(), "restore-comments-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "snapshot");
  const restored = join(dir, "restored");
  await createStateBackup(root, file);
  await restoreStateBackup(file, restored, root);
  expect(await inspectJobDispatch(restored, target)).toBeTruthy();
  const { runJobsCommand } = await import("../src/server/jobs-cli.ts");
  const review = JSON.parse(await runJobsCommand(["inspect", target.jobId], restored));
  expect(review.comment).toMatchObject({ clickUpTaskId: "synthetic", kind: "pickup" });
  const command = ["reconcile", target.jobId, "committed", review.token];
  await runJobsCommand(command, restored);
  await expect(runJobsCommand(command, restored)).rejects.toThrow();
  expect(await inspectJobDispatch(restored, target)).toBeUndefined();
  const state = await getClickUpSyncState(restored);
  expect(state.pendingComment).toBeUndefined();
  expect(state.tasks["synthetic"]?.pickedUpCommentPosted).toBe(true);
});
