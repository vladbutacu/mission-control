import { execFileSync } from "node:child_process";
import { onboardProject, projectDir } from "../src/core/projects/registry.ts";
import { defineProjectJob, listProjectJobs, runProjectJob, scopedJobId, setProjectJobRunMode } from "../src/core/projects/scoped-autonomy.ts";
import { AUTONOMY_JOB_HANDLERS } from "../src/autonomy/registry.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import * as storage from "../src/core/infra/fs.ts";
import { listAutonomyJobs, runAutonomyJob, setAutonomyJobRunMode, setAutonomyJobStatus } from "../src/autonomy/jobs.ts";
import { autonomyRunsPath, jobsPath, type AutonomyRunResult } from "../src/autonomy/job-types.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "autonomy-concurrency-"));
  await ensureHarnessRepository(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function makeBarrier() {
  let release!: () => void;
  let signal!: () => void;
  const ready = new Promise<void>((resolve) => { signal = resolve; });
  const resumed = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release, wait: () => { signal(); return resumed; } };
}

function blockRead(file: string) {
  const barrier = makeBarrier();
  const read = storage.readJsonFile;
  const spy = vi.spyOn(storage, "readJsonFile").mockImplementation(async (base, target, fallback) => {
    const value = await read(base, target, fallback);
    if (target === file) {
      spy.mockRestore();
      await barrier.wait();
    }
    return value;
  });
  return barrier;
}

it("rechecks a stale global seed after a pause and mode edit", async () => {
  const id = "clickup-ticket-sync";
  await setAutonomyJobStatus(root, id, "active");
  const jobs = await listAutonomyJobs(root);
  const completion = makeBarrier();
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, id).mockImplementation(async () => {
    await completion.wait();
    return { jobId: id, status: "completed", proposalsCreated: 0, summary: "fixture" };
  });
  const running = runAutonomyJob(root, id);
  await completion.ready;
  await storage.writeJsonFile(root, jobsPath(root), jobs.slice(1));
  const barrier = blockRead(jobsPath(root));
  const stale = listAutonomyJobs(root);
  await barrier.ready;
  const second = blockRead(jobsPath(root));
  const other = listAutonomyJobs(root);
  await second.ready;
  try {
    const pause = setAutonomyJobStatus(root, id, "paused");
    const mode = setAutonomyJobRunMode(root, id, "manual");
    completion.release();
    await Promise.all([pause, mode, running]);
  } finally {
    second.release();
    barrier.release();
  }
  await Promise.all([stale, other]);
  expect(handler).toHaveBeenCalledOnce();
  const current = await storage.readJsonFile(root, jobsPath(root), jobs);
  expect(current.find((job) => job.id === id)).toMatchObject({ status: "paused", runMode: "manual", lastSummary: "fixture" });
  expect(await listAutonomyJobs(root)).toEqual(current);
  await expect(runAutonomyJob(root, id)).rejects.toThrow("not active");
  await setAutonomyJobRunMode(root, id, "automatic");
  await setAutonomyJobRunMode(root, id, "manual");
  expect(await listAutonomyJobs(root)).toEqual(current);
});

it("keeps concurrent project definitions, run metadata and both scopes of history", async () => {
  const repoPath = path.join(root, "fixture");
  execFileSync("git", ["init", "-q", repoPath]);
  const { id } = await onboardProject(root, { repoPath, name: "Fixture" });
  const jobId = "tech-debt-sweep";
  const globalId = "worktree-cleanup-sweep";
  await setAutonomyJobStatus(root, globalId, "active");
  const updates = vi.spyOn(storage, "updateJsonFile");
  const localBarrier = blockRead(path.join(projectDir(root, id), "autonomy-jobs.json"));
  const stale = listProjectJobs(root, id);
  await localBarrier.ready;
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, globalId).mockResolvedValue({
    jobId: globalId, status: "completed", proposalsCreated: 0, summary: "fixture"
  });
  const definition = {
    id: jobId, title: "Synthetic maintenance", description: "Test only",
    schedule: "every-3h", runMode: "manual", approvalPolicy: "synthetic-task"
  };
  const inHandler = blockRead(path.join(projectDir(root, id), "tech-debt.json"));
  const localRun = runProjectJob(root, id, jobId);
  await inHandler.ready;
  const before = (await listProjectJobs(root, id)).find((job) => job.id === jobId)!;
  expect(before.schedule).toBe("every-2d");
  expect(await defineProjectJob(root, id, definition)).toMatchObject({ ok: true });
  await setProjectJobRunMode(root, id, jobId, "automatic");
  const globalRun = runAutonomyJob(root, globalId);
  inHandler.release();
  const [global, local] = await Promise.all([globalRun, localRun]);
  localBarrier.release();
  await stale;
  expect(handler).toHaveBeenCalledOnce();
  expect(global.status).toBe("completed");
  expect(local.status).toBe("completed");
  const current = (await listProjectJobs(root, id)).find((job) => job.id === jobId)!;
  expect(current).toMatchObject({ ...definition, runMode: "automatic", lastSummary: local.summary });
  expect(Date.parse(current.nextRunAt!) - Date.parse(current.lastRunAt!)).toBe(3 * 3600000);
  const history = await storage.readJsonFile<AutonomyRunResult[]>(root, autonomyRunsPath(root), []);
  expect(history).toHaveLength(2);
  expect(updates.mock.calls.filter(([, file]) => file === autonomyRunsPath(root))).toHaveLength(2);
  expect(history).toContainEqual({ ...global, attemptId: expect.any(String) });
  expect(history).toContainEqual({ ...local, attemptId: expect.any(String), jobId: scopedJobId(id, jobId) });
});

it("preserves a paused manual ClickUp job when only its approval policy is outdated", async () => {
  const id = "clickup-ticket-sync";
  await setAutonomyJobStatus(root, id, "paused");
  const current = await setAutonomyJobRunMode(root, id, "manual");
  const jobs = await listAutonomyJobs(root);
  await storage.writeJsonFile(root, jobsPath(root), jobs.map((job) =>
    job.id === id ? { ...job, approvalPolicy: "proposal-only" } : job
  ));
  expect((await listAutonomyJobs(root)).find((job) => job.id === id)).toEqual(current);
  expect(await storage.readJsonFile(root, jobsPath(root), [])).toEqual(jobs);
});
