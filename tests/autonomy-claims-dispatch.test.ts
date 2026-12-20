import { stubEnabledAgentToolsAsInstalled } from "./helpers/installed-agent-tools.ts";
import * as storage from "../src/core/infra/fs.ts";
import { projectDir } from "../src/core/projects/registry.ts";
import { listTasks } from "../src/core/tasks/tasks.ts";
import { jobsPath } from "../src/autonomy/job-types.ts";
import { execFileSync } from "node:child_process";
import request from "supertest";
import { createServer } from "../src/server/app.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { defineProjectJob, pickDueProjectJob, runProjectJob, setProjectJobRunMode } from "../src/core/projects/scoped-autonomy.ts";
import { setAutonomyJobRunMode, setAutonomyJobStatus } from "../src/autonomy/jobs.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { readJsonFile } from "../src/core/infra/fs.ts";
import { pickDueAutomaticJob, runAutonomyJob } from "../src/autonomy/jobs.ts";
import { autonomyRunsPath } from "../src/autonomy/job-types.ts";
import { AUTONOMY_JOB_HANDLERS } from "../src/autonomy/registry.ts";

let root: string;
const id = "worktree-cleanup-sweep";
const result = { jobId: id, status: "completed", proposalsCreated: 0, summary: "Synthetic work" } as const;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dispatch-"));
  await ensureHarnessRepository(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

it("admits a scheduled occurrence once across overlapping workers and late retries", async () => {
  const due = await pickDueAutomaticJob(root);
  expect(due?.id).toBe(id);
  const invocation = { scheduledAt: due!.nextRunAt! };
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, id).mockResolvedValue(result);
  const outcomes = await Promise.all([
    runAutonomyJob(root, id, invocation),
    runAutonomyJob(root, id, invocation)
  ]);
  expect(handler).toHaveBeenCalledOnce();
  expect(outcomes.map(outcome => outcome.status).sort()).toEqual(["blocked", "completed"]);
  expect((await runAutonomyJob(root, id, invocation)).status).toBe("blocked");
  expect(handler).toHaveBeenCalledOnce();
  expect(await readJsonFile(root, autonomyRunsPath(root), [])).toHaveLength(1);
  expect((await runAutonomyJob(root, id, { requestId: randomUUID() })).status).toBe("completed");
  expect(handler).toHaveBeenCalledTimes(2);
});

it("deduplicates retries of one Run now request but admits a new request", async () => {
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, id).mockResolvedValue(result);
  const post = (requestId: string) => request(createServer({ root, testMode: true }))
    .post(`/api/autonomy/jobs/${id}/run`).send({ requestId }).expect(200);
  const first = randomUUID();
  expect((await post(first)).body.status).toBe("completed");
  expect((await post(first)).body.status).toBe("blocked");
  expect((await post(randomUUID())).body.status).toBe("completed");
  expect(handler).toHaveBeenCalledTimes(2);
  expect(await readJsonFile(root, autonomyRunsPath(root), [])).toHaveLength(2);
});

it("checks a stale automatic selection against current manual mode and pause", async () => {
  const due = await pickDueAutomaticJob(root);
  const selected = { scheduledAt: due!.nextRunAt! };
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, id).mockResolvedValue(result);
  await setAutonomyJobRunMode(root, id, "manual");
  expect((await runAutonomyJob(root, id, selected)).status).toBe("blocked");
  await setAutonomyJobStatus(root, id, "paused");
  await expect(runAutonomyJob(root, id, selected)).rejects.toThrow("not active");
  expect(handler).not.toHaveBeenCalled();
});

it("withholds late results and skips the uncertain job without starving its neighbor", async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, id).mockImplementation(async () => {
    clock.mockReturnValue(start + 24 * 3600000);
    return result;
  });
  const selected = { requestId: randomUUID() };
  expect((await runAutonomyJob(root, id, selected)).status).toBe("blocked");
  expect(await readJsonFile(root, autonomyRunsPath(root), [])).toHaveLength(0);
  expect((await runAutonomyJob(root, id, selected)).status).toBe("blocked");
  expect((await runAutonomyJob(root, id, { requestId: randomUUID() })).status).toBe("blocked");
  expect((await pickDueAutomaticJob(root))?.id).toBe("merge-status-sweep");
  expect(handler).toHaveBeenCalledOnce();
});

it("uses the same occurrence protection in project dispatch and manual requests", async () => {
  const repoPath = join(root, "fixture");
  execFileSync("git", ["init", "-q", repoPath]);
  const { id: project } = await onboardProject(root, { repoPath, name: "Fixture" });
  const job = "tech-debt-sweep";
  await setProjectJobRunMode(root, project, job, "automatic");
  const due = await pickDueProjectJob(root);
  expect(due).toMatchObject({ projectId: project, jobName: job });
  const run = () => runProjectJob(root, project, job, { scheduledAt: due!.scheduledAt });
  expect((await Promise.all([run(), run()])).map(r => r.status).sort()).toEqual(["blocked", "completed"]);
  expect((await run()).status).toBe("blocked");
  const app = createServer({ root, testMode: true });
  const requestId = randomUUID();
  const post = () => request(app).post(`/api/projects/${project}/jobs/${job}/run`).send({ requestId }).expect(200);
  expect((await post()).body.status).toBe("completed");
  expect((await post()).body.status).toBe("blocked");
  expect(await readJsonFile(root, autonomyRunsPath(root), [])).toHaveLength(2);
});

function pauseRead(target: string) {
  let resume!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const read = storage.readJsonFile;
  const hook = vi.spyOn(storage, "readJsonFile").mockImplementation(async (base, name, fallback) => {
    const data = await read(base, name, fallback);
    if (name === target) {
      hook.mockRestore();
      entered();
      await gate;
    }
    return data;
  });
  return { resume, ready };
}

it("rechecks a pause that committed during admission", async () => {
  const due = await pickDueAutomaticJob(root);
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, id).mockResolvedValue(result);
  const control = pauseRead(jobsPath(root));
  const run = runAutonomyJob(root, id, { scheduledAt: due!.nextRunAt! });
  await control.ready;
  try {
    await setAutonomyJobStatus(root, id, "paused");
  } finally { control.resume(); }
  await expect(run).rejects.toThrow("not active");
  expect(handler).not.toHaveBeenCalled();
  expect(await readJsonFile(root, autonomyRunsPath(root), [])).toHaveLength(0);
});

it("prevents a delayed project handler from creating or approving work after expiry", async () => {
  const repoPath = join(root, "fixture");
  execFileSync("git", ["init", "-q", repoPath]);
  const { id: project } = await onboardProject(root, { repoPath, name: "Fixture" });
  const debt = join(projectDir(root, project), "tech-debt.json");
  const items = [{ id: "local", title: "Synthetic maintenance", description: "Local regression only." }];
  await storage.writeJsonFile(root, debt, items);
  const control = pauseRead(debt);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const run = runProjectJob(root, project, "tech-debt-sweep");
  await control.ready;
  clock.mockReturnValue(now + 24 * 3600000);
  control.resume();
  expect((await run).status).toBe("blocked");
  expect(await listTasks(root)).toHaveLength(0);
  expect(await readJsonFile(root, debt, [])).toEqual(items);
  expect(await readJsonFile(root, autonomyRunsPath(root), [])).toHaveLength(0);
});

it("dispatches a project job named constructor through its custom instructions", async () => {
  stubEnabledAgentToolsAsInstalled();
  const repoPath = join(root, "fixture");
  execFileSync("git", ["init", "-q", repoPath]);
  const { id: project } = await onboardProject(root, { repoPath, name: "Fixture" });
  const definition = await defineProjectJob(root, project, {
    id: "constructor", title: "Constructor review", description: "Review constructors.",
    schedule: "every-1d", runMode: "manual", approvalPolicy: "read-only", instructions: "Review constructors."
  });
  expect(definition.ok).toBe(true);
  const runTurn = vi.fn(async () => ({ reply: "Reviewed.", command: "fixture", exitCode: 0, rawLog: "" }));
  await runProjectJob(root, project, "constructor", { runner: { agent: "codex", runTurn, abort() {} } });
  expect(runTurn).toHaveBeenCalledOnce();
});

it("blocks a global job when its only handler would be inherited", async () => {
  const original = Object.getPrototypeOf(AUTONOMY_JOB_HANDLERS);
  const handler = AUTONOMY_JOB_HANDLERS[id]!;
  const inherited = vi.fn().mockResolvedValue(result);
  try {
    delete AUTONOMY_JOB_HANDLERS[id];
    Object.setPrototypeOf(AUTONOMY_JOB_HANDLERS, { [id]: inherited });
    expect((await runAutonomyJob(root, id)).status).toBe("blocked");
    expect(inherited).not.toHaveBeenCalled();
  } finally {
    Object.setPrototypeOf(AUTONOMY_JOB_HANDLERS, original);
    AUTONOMY_JOB_HANDLERS[id] = handler;
  }
});
