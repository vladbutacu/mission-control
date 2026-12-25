import { reconcileAgentRun } from "../src/autonomy/job-effect-recovery.ts";
import { attemptId, jobClaimKey } from "../src/autonomy/job-claims.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAutonomyAgentTurn } from "../src/autonomy/agent-run.ts";
import { inspectJobDispatch, reconcileJobDispatch } from "../src/autonomy/job-recovery.ts";
import { runAutonomyJob } from "../src/autonomy/jobs.ts";
import { AUTONOMY_JOB_HANDLERS } from "../src/autonomy/registry.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { pathExists, readJsonFile, writeJsonFile } from "../src/core/infra/fs.ts";
import { listAllRuns, runsPathFor } from "../src/core/tasks/runs.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { stubEnabledAgentToolsAsInstalled } from "./helpers/installed-agent-tools.ts";

let root: string;
const jobId = "worktree-cleanup-sweep";
const target = { role: "operator", scope: "harness", jobId } as const;
const stateFileName = "synthetic-agent.json";

beforeEach(async () => {
  stubEnabledAgentToolsAsInstalled();
  root = await mkdtemp(join(tmpdir(), "dispatch-agent-"));
  await ensureHarnessRepository(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

it("recovers an expired agent turn without accepting its result and actually runs a retry", async () => {
  const runner = new DeterministicAgentRunner();
  const run = runner.runTurn.bind(runner);
  const turn = vi.spyOn(runner, "runTurn").mockImplementationOnce(async request => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7200000);
    return run(request);
  });
  const afterTurn = vi.fn(async () => {});
  vi.spyOn(AUTONOMY_JOB_HANDLERS, jobId).mockImplementation(async root => ({
    jobId, ...await runAutonomyAgentTurn(root, {
      taskId: "autonomy:synthetic", taskTitle: "Synthetic", stateFileName,
      buildContext: async () => "fixture", buildPrompt: () => "fixture",
      skipSummary: "Skipped", blockedSummary: () => "Blocked", completedSummary: () => "Ran", afterTurn
    }, { runner })
  }));
  const dispatch = () => runAutonomyJob(root, jobId, { requestId: "synthetic" });
  expect((await dispatch()).status).toBe("blocked");
  expect(turn).toHaveBeenCalledOnce();
  const [interrupted] = await listAllRuns(root);
  expect(interrupted).toMatchObject({ status: "interrupted", blockedReason: expect.stringMatching(/expired/i) });
  const { listJobReviews } = await import("../src/autonomy/runtime.ts");
  expect(await listJobReviews(root)).toMatchObject([{ jobId }]);
  expect(await pathExists(root, join(root, "data/runs", interrupted!.id, "summary.md"))).toBe(false);
  expect(afterTurn).not.toHaveBeenCalled();
  const lease = (await inspectJobDispatch(root, target))!;
  expect(await reconcileJobDispatch(root, target, lease, "retry")).toBe(true);
  expect(await listJobReviews(root)).toEqual([]);
  expect(await listAllRuns(root)).toMatchObject([{ id: interrupted!.id, status: "interrupted" }]);
  expect(await readJsonFile(root, join(root, "data/state", stateFileName), null)).toEqual({});
  expect(await dispatch()).toMatchObject({ status: "completed", summary: "Ran" });
  expect(turn).toHaveBeenCalledTimes(2);
  expect(afterTurn).toHaveBeenCalledOnce();
});

it("keeps a newer project lock and unrelated turns and refuses a cross-project state path", async () => {
  const projectId = "proj-test";
  const key = jobClaimKey("project:proj-test:fixture", "manual:test");
  const lease = { key, generation: 1, expiresAt: 100 };
  const id = attemptId(lease);
  const nextId = attemptId({ ...lease, generation: 2 });
  const stateFileName = "proj-test/fixture.json";
  const file = runsPathFor(root, projectId);
  const state = join(root, "data/state", stateFileName);
  const newer = { runningAttempt: nextId, runningSince: new Date().toISOString(), turnCount: 3 };
  await writeJsonFile(root, state, newer);
  const run = { id: "original", projectId, taskId: "autonomy:project:proj-test:fixture", status: "running",
    autonomyAttempt: { id, stateFileName } };
  const next = { ...run, id: "later", autonomyAttempt: { id: nextId, stateFileName } };
  await writeJsonFile(root, file, [{ ...run, autonomyAttempt: { id, stateFileName: "other/fixture.json" } }]);
  await expect(reconcileAgentRun(root, lease)).rejects.toThrow("Invalid autonomy state");
  await writeJsonFile(root, file, [next, run]);
  await reconcileAgentRun(root, lease);
  expect(await readJsonFile(root, state, null)).toEqual(newer);
  expect(await readJsonFile(root, file, [])).toEqual([next, expect.objectContaining({ id: "original", status: "interrupted" })]);
});

it("blocks a zero-exit turn with rejected MCP requests and keeps its review backlog", async () => {
  const afterTurn = vi.fn(async () => {});
  const runner = new DeterministicAgentRunner();
  vi.spyOn(runner, "runTurn").mockResolvedValue({
    command: "codex", reply: "Finished", exitCode: 0, rawLog: JSON.stringify({
      type: "item.completed", item: { type: "tool_call", server: "mission-control", tool: "list_tasks",
        error: { message: "MCP tool call cancelled: interactive approval is unavailable in exec mode" } }
    })
  });
  const result = await runAutonomyAgentTurn(root, {
    taskId: "autonomy:test", taskTitle: "Test", stateFileName, buildContext: async () => "", buildPrompt: () => "Review",
    skipSummary: "Skipped", blockedSummary: reason => reason, completedSummary: () => "Done", afterTurn
  }, { runner });
  expect(result).toMatchObject({ status: "blocked", summary: expect.stringContaining("list_tasks") });
  expect(afterTurn).not.toHaveBeenCalled();
});

it("keeps the backlog when a review reports that an action requires approval", async () => {
  const afterTurn = vi.fn(async () => {});
  const runner = new DeterministicAgentRunner();
  vi.spyOn(runner, "runTurn").mockResolvedValue({
    command: "fixture", reply: "Reviewing recent runs.\n\nNEEDS_APPROVAL Capture the proposed fix", exitCode: 0, rawLog: ""
  });
  const result = await runAutonomyAgentTurn(root, {
    taskId: "autonomy:test", taskTitle: "Test", stateFileName, buildContext: async () => "", buildPrompt: () => "Review",
    skipSummary: "Skipped", blockedSummary: reason => reason, completedSummary: () => "Done", afterTurn
  }, { runner });
  expect(result).toMatchObject({ status: "blocked", summary: expect.stringContaining("proposed fix") });
  expect(afterTurn).not.toHaveBeenCalled();
});

it("runs an approved retry after a crash between locking and creating the run", async () => {
  const runner = new DeterministicAgentRunner();
  const turn = vi.spyOn(runner, "runTurn");
  const { commitAttempt } = await import("../src/core/infra/commit.ts");
  const handler = vi.spyOn(AUTONOMY_JOB_HANDLERS, jobId);
  handler.mockImplementationOnce(async () => {
    await writeJsonFile(root, join(root, "data/state", stateFileName), {
      runningSince: new Date().toISOString(), runningAttempt: commitAttempt()
    });
    throw Error("Interrupted before run creation");
  }).mockImplementationOnce(async () => ({
    jobId, ...await runAutonomyAgentTurn(root, {
      taskId: "autonomy:synthetic", taskTitle: "Synthetic", stateFileName,
      buildContext: async () => "", buildPrompt: () => "Review",
      skipSummary: "Skipped", blockedSummary: () => "Blocked", completedSummary: () => "Ran"
    }, { runner })
  }));
  const dispatch = () => runAutonomyJob(root, jobId, { requestId: "retry" });
  expect((await dispatch()).status).toBe("blocked");
  const lease = (await inspectJobDispatch(root, target))!;
  expect(await reconcileJobDispatch(root, target, lease, "retry")).toBe(true);
  expect(await dispatch()).toMatchObject({ status: "completed", summary: "Ran" });
  expect(turn).toHaveBeenCalledOnce();
});
