import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { AUTONOMY_JOB_HANDLERS } from "../src/autonomy/registry.ts";
import { runAutonomyJob, setAutonomyJobStatus } from "../src/autonomy/jobs.ts";
import { createRun, updateRun } from "../src/core/tasks/runs.ts";
import { commitAttempt } from "../src/core/infra/commit.ts";
import { inspectFailedJob, runFailedJobAgain } from "../src/autonomy/failed-job.ts";

let root: string;
const target = { jobId: "worktree-cleanup-sweep" };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "failed-job-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it("shows a settled blocked reason, retains history and dispatches a rerun once", async () => {
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, target.jobId)
    .mockResolvedValueOnce({ jobId: target.jobId, status: "blocked", summary: "Repository unavailable", proposalsCreated: 0 })
    .mockResolvedValue({ jobId: target.jobId, status: "completed", summary: "Repaired", proposalsCreated: 0 });
  await runAutonomyJob(root, target.jobId);
  const failure = await inspectFailedJob(root, target);
  expect(failure).toMatchObject({ action: "run", reason: "Repository unavailable" });
  expect(failure.time).toBeTruthy();
  expect(failure.run).toBeUndefined();
  await runFailedJobAgain(root, target, "repeat");
  await runFailedJobAgain(root, target, "repeat");
  expect(handler).toHaveBeenCalledTimes(2);
  expect(await inspectFailedJob(root, target)).toMatchObject({ action: "none", lastStatus: "completed" });
});

it("prioritizes an uncertain attempt over an older failure and rejects rerun", async () => {
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, target.jobId)
    .mockResolvedValueOnce({ jobId: target.jobId, status: "blocked", summary: "Old failure", proposalsCreated: 0 })
    .mockRejectedValueOnce(Error("Connection lost"));
  await runAutonomyJob(root, target.jobId);
  await runAutonomyJob(root, target.jobId);
  expect(await inspectFailedJob(root, target)).toMatchObject({ action: "review", reason: "Old failure" });
  await expect(runFailedJobAgain(root, target, "retry")).rejects.toThrow();
  const { inspectJobResolution, resolveJobReview } = await import("../src/autonomy/job-review-resolution.ts");
  const id = (await inspectFailedJob(root, target)).reviewId!;
  const inspection = await inspectJobResolution(root, id);
  if (inspection.status !== "pending" || !inspection.token) throw Error("Missing inspection");
  expect(await resolveJobReview(root, id, "operator", inspection.token, "committed", "completed")).toBe(true);
  expect(await inspectFailedJob(root, target)).toMatchObject({ action: "none", lastStatus: "completed",
    history: expect.arrayContaining([{ reason: "Old failure" }]) });
  await expect(runFailedJobAgain(root, target, "another")).rejects.toThrow();
  expect(handler).toHaveBeenCalledTimes(2);
});

it("rechecks a pause after inspection before allowing a rerun", async () => {
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, target.jobId)
    .mockResolvedValue({ jobId: target.jobId, status: "blocked", summary: "Unavailable", proposalsCreated: 0 });
  await runAutonomyJob(root, target.jobId);
  expect(await inspectFailedJob(root, target)).toMatchObject({ action: "run" });
  await setAutonomyJobStatus(root, target.jobId, "paused");
  expect(await inspectFailedJob(root, target)).toMatchObject({ action: "paused" });
  await expect(runFailedJobAgain(root, target, "retry")).rejects.toThrow();
  expect(handler).toHaveBeenCalledTimes(1);
});

it("rejects a stale failure revision even when the intervening rerun also failed", async () => {
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, target.jobId)
    .mockResolvedValue({ jobId: target.jobId, status: "blocked", summary: "Unavailable", proposalsCreated: 0 });
  await runAutonomyJob(root, target.jobId);
  const first = await inspectFailedJob(root, target);
  await runFailedJobAgain(root, target, "first", first.time);
  await expect(runFailedJobAgain(root, target, "stale", first.time)).rejects.toThrow();
  expect(handler).toHaveBeenCalledTimes(2);
});

it("links only evidence from the matching job attempt", async () => {
  let runId = "";
  vi.spyOn(AUTONOMY_JOB_HANDLERS, target.jobId).mockImplementation(async () => {
    const run = await createRun(root, {
      taskId: `autonomy:${target.jobId}`, taskTitle: "Cleanup", agent: "codex",
      status: "running", startedAt: new Date().toISOString(), artifacts: ["summary.md"],
      autonomyAttempt: { id: commitAttempt()!, stateFileName: "cleanup.json" }
    });
    runId = run.id;
    await updateRun(root, run.id, { status: "blocked", completedAt: new Date().toISOString(), blockedReason: "Repository unavailable" });
    return { jobId: target.jobId, status: "blocked", summary: "Repository unavailable", proposalsCreated: 0 };
  });
  await runAutonomyJob(root, target.jobId);
  expect((await inspectFailedJob(root, target)).run?.artifacts).toEqual([]);
  const dir = join(root, "data/runs", runId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "summary.md"), "Evidence");
  expect((await inspectFailedJob(root, target)).run).toMatchObject({ id: runId, reason: "Repository unavailable", artifacts: ["summary.md"] });
});

it("does not attach an older run to a later failure without run evidence", async () => {
  vi.spyOn(AUTONOMY_JOB_HANDLERS, target.jobId).mockImplementationOnce(async () => {
    const run = await createRun(root, {
      taskId: `autonomy:${target.jobId}`, taskTitle: "Cleanup", agent: "codex",
      status: "running", startedAt: new Date().toISOString(), artifacts: ["summary.md"],
      autonomyAttempt: { id: commitAttempt()!, stateFileName: "cleanup.json" }
    });
    await updateRun(root, run.id, { status: "blocked", completedAt: new Date().toISOString(), blockedReason: "First failure" });
    return { jobId: target.jobId, status: "blocked", summary: "First failure", proposalsCreated: 0 };
  }).mockResolvedValueOnce({ jobId: target.jobId, status: "blocked", summary: "Second failure before launch", proposalsCreated: 0 });
  await runAutonomyJob(root, target.jobId);
  await runAutonomyJob(root, target.jobId);
  expect((await inspectFailedJob(root, target)).run).toBeUndefined();
});
