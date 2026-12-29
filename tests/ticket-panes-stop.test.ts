import { beforeEach, describe, expect, it, vi } from "vitest";
import { listAllRuns, updateRun } from "../src/core/tasks/runs.ts";
import { getTask, pauseTask } from "../src/core/tasks/tasks.ts";
import { abortInflightTurn } from "../src/runtime/sessions.ts";
import { stopRun } from "../src/server/routes/run-control.ts";

vi.mock("../src/core/tasks/runs.ts", () => ({ listAllRuns: vi.fn(), updateRun: vi.fn() }));
vi.mock("../src/core/tasks/tasks.ts", () => ({ getTask: vi.fn(), pauseTask: vi.fn() }));
vi.mock("../src/runtime/sessions.ts", () => ({ abortInflightTurn: vi.fn() }));

beforeEach(() => { vi.resetAllMocks(); });

describe("stopping a ticket run", () => {
  beforeEach(() => {
    vi.mocked(listAllRuns).mockResolvedValue([{ id: "old", taskId: "task", status: "running" }] as never);
    vi.mocked(getTask).mockResolvedValue({ id: "task", runId: "new" } as never);
  });

  it("rejects a historical run without stopping the current attempt", async () => {
    await expect(stopRun("/fixture", "old")).rejects.toThrow("no longer current");
    expect(abortInflightTurn).not.toHaveBeenCalled();
    expect(updateRun).not.toHaveBeenCalled();
    expect(pauseTask).not.toHaveBeenCalled();
  });

  it("rejects a delayed stop for a completed run even when it is still the latest", async () => {
    vi.mocked(getTask).mockResolvedValue({ id: "task", runId: "old" } as never);
    vi.mocked(listAllRuns).mockResolvedValue([{ id: "old", taskId: "task", status: "completed" }] as never);
    await expect(stopRun("/fixture", "old")).rejects.toThrow("no longer current");
    expect(abortInflightTurn).not.toHaveBeenCalled();
    expect(updateRun).not.toHaveBeenCalled();
    expect(pauseTask).not.toHaveBeenCalled();
  });

  it("stops the current attempt", async () => {
    vi.mocked(getTask).mockResolvedValue({ id: "task", runId: "old" } as never);
    await expect(stopRun("/fixture", "old")).resolves.toEqual({ killed: true, aborted: undefined });
    expect(abortInflightTurn).toHaveBeenCalledWith("task", "old");
    expect(pauseTask).toHaveBeenCalledWith("/fixture", "task", expect.objectContaining({ runId: "old" }), "old");
  });
});

it("aborts a runner that registers while the pause is being persisted", async () => {
  const sessions = await vi.importActual<typeof import("../src/runtime/sessions.ts")>("../src/runtime/sessions.ts");
  const runner = { abort: vi.fn() };
  vi.mocked(listAllRuns).mockResolvedValue([{ id: "run", taskId: "task", status: "running" }] as never);
  vi.mocked(getTask).mockResolvedValue({ id: "task", runId: "run" } as never);
  vi.mocked(abortInflightTurn).mockImplementation(sessions.abortInflightTurn);
  vi.mocked(pauseTask).mockImplementation(async () => {
    sessions.registerInflightTurn("task", runner as never, "run");
    return { id: "task", runId: "run", pausedAt: new Date().toISOString() } as never;
  });
  try {
    expect((await stopRun("/fixture", "run")).aborted).toBe(true);
    expect(runner.abort).toHaveBeenCalledOnce();
    expect(sessions.canLaunchInflightTurn("task", "run")).toBe(false);
  } finally { sessions.clearInflightTurn("task", "run"); }
});

it("still aborts the matching runner if persisting the task pause fails", async () => {
  vi.mocked(getTask).mockResolvedValue({ id: "task", runId: "run" } as never);
  vi.mocked(listAllRuns).mockResolvedValue([{ id: "run", taskId: "task", status: "running" }] as never);
  vi.mocked(pauseTask).mockRejectedValueOnce(Error("Write failed"));
  await expect(stopRun("/fixture", "run")).rejects.toThrow("Write failed");
  expect(abortInflightTurn).toHaveBeenCalledWith("task", "run");
});

it("stops a registered run when its task link is still pending", async () => {
  vi.mocked(getTask).mockResolvedValue({ id: "task" } as never);
  vi.mocked(listAllRuns).mockResolvedValue([{ id: "run", taskId: "task", status: "running" }] as never);
  vi.mocked(pauseTask).mockResolvedValue({ id: "task", runId: "run" } as never);
  vi.mocked(abortInflightTurn).mockImplementation((_task, run) => run === "run");
  expect((await stopRun("/fixture", "run")).aborted).toBe(true);
});
