import { inspectJobDispatch, reconcileJobDispatch } from "../src/autonomy/job-recovery.ts";
import { runClaimedJob } from "../src/autonomy/job-claims.ts";
import { projectJobsPath, scopedJobId } from "../src/core/projects/scoped-autonomy.ts";
import { readJsonFile, writeJsonFile } from "../src/core/infra/fs.ts";
import type { AutonomyJob } from "../src/autonomy/job-types.ts";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { listAutonomyJobs, runAutonomyJob, setAutonomyJobStatus } from "../src/autonomy/jobs.ts";
import { AUTONOMY_JOB_HANDLERS } from "../src/autonomy/registry.ts";

let root: string;
const jobId = "worktree-cleanup-sweep";
const target = { role: "operator", scope: "harness", jobId } as const;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dispatch-recovery-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

async function crash(scheduledAt?: string) {
  const child = fork(new URL("./helpers/dispatch-worker.ts", import.meta.url),
    [root, jobId, ...(scheduledAt ? [scheduledAt] : [])], {
      execArgv: ["--import", "tsx"],
      env: { HOME: root, TMPDIR: root, HARNESS_AGENTKIT_ROOT: process.env["HARNESS_AGENTKIT_ROOT"] }
    });
  const exit = once(child, "exit");
  try {
    expect(await Promise.race([once(child, "message", { signal: AbortSignal.timeout(15000) }), exit]))
      .toEqual(["entered", undefined]);
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
}

const job = async () => (await listAutonomyJobs(root)).find(item => item.id === jobId)!;

it("finds a killed manual run without a request id and fences stale operator decisions", async () => {
  await crash();
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, jobId).mockRejectedValue(Error("Synthetic failure"));
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7200000);
  expect((await runAutonomyJob(root, jobId)).status).toBe("blocked");
  expect(handler).not.toHaveBeenCalled();
  const first = (await inspectJobDispatch(root, target))!;
  expect(first.key.occurrence).toMatch(/^manual:/);
  expect(await reconcileJobDispatch(root, target, first, "retry")).toBe(true);
  expect(handler).not.toHaveBeenCalled();
  await runAutonomyJob(root, jobId, { requestId: first.key.occurrence.slice(7) });
  expect(handler).toHaveBeenCalledOnce();
  clock.mockReturnValue(Date.now() + 7200000);
  expect(await reconcileJobDispatch(root, target, first, "committed")).toBe(false);
  expect((await inspectJobDispatch(root, target))?.generation).toBe(first.generation + 1);
});

it("advances only the interrupted due occurrence and keeps the operator pause", async () => {
  const due = (await job()).nextRunAt!;
  await crash(due);
  expect(await inspectJobDispatch(root, target)).toBeUndefined();
  vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(Date.now() + 7200000);
  const lease = (await inspectJobDispatch(root, target))!;
  await setAutonomyJobStatus(root, jobId, "paused");
  expect(await reconcileJobDispatch(root, target, lease, "committed")).toBe(true);
  const updated = await job();
  expect(updated.status).toBe("paused");
  expect(Date.parse(updated.nextRunAt!)).toBeGreaterThan(Date.now());
  expect(await inspectJobDispatch(root, target)).toBeUndefined();
});

it.each([true, false])("limits project recovery to the matching schedule (edited %s)", async edited => {
  const projectId = "proj-test";
  const project = { role: "operator", scope: "project", jobId, projectId } as const;
  const file = projectJobsPath(root, projectId);
  const current = await job();
  const due = current.nextRunAt!;
  vi.useFakeTimers({ toFake: ["Date"] });
  await writeJsonFile(root, file, [current]);
  await runClaimedJob({
    root, file, lineage: scopedJobId(projectId, jobId), invocation: { scheduledAt: due },
    current: async () => current,
    async execute() {
      vi.setSystemTime(Date.now() + 7200000);
      return { jobId, status: "completed", proposalsCreated: 0, summary: "Synthetic" };
    },
    async record() { throw Error("Unexpected record"); }
  });
  const stored = { ...current, title: "Operator edit", runMode: "manual",
    nextRunAt: edited ? new Date(Date.now() + 86400000).toISOString() : due };
  await writeJsonFile(root, file, [stored]);
  const lease = (await inspectJobDispatch(root, project))!;
  expect(await inspectJobDispatch(root, target)).toBeUndefined();
  await expect(inspectJobDispatch(root, { ...project, role: "viewer" } as unknown as typeof project))
    .rejects.toThrow("Operator required");
  expect(await reconcileJobDispatch(root, target, lease, "retry")).toBe(false);
  expect(await reconcileJobDispatch(root, { ...project, projectId: "other" }, lease, "retry")).toBe(false);
  expect(await reconcileJobDispatch(root, project, lease, "committed")).toBe(true);
  const [updated] = await readJsonFile<AutonomyJob[]>(root, file, []);
  if (edited) expect(updated).toEqual(stored);
  else {
    expect(updated).toMatchObject({ title: stored.title, runMode: "manual" });
    expect(Date.parse(updated!.nextRunAt!)).toBeGreaterThan(Date.now());
  }
  expect(await job()).toEqual(current);
});

it("exposes a killed dispatch for review at startup before its lease expires", async () => {
  await crash();
  expect(await inspectJobDispatch(root, target)).toBeUndefined();
  const { reconcileInterruptedTasks } = await import("../src/core/bootstrap/reconciliation.ts");
  await reconcileInterruptedTasks(root);
  const lease = await inspectJobDispatch(root, target);
  expect(lease?.key.lineage).toBe(jobId);
  await reconcileInterruptedTasks(root);
  expect(await inspectJobDispatch(root, target)).toEqual(lease);
});
