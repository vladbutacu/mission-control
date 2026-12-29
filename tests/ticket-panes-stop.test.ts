import { beforeEach, describe, expect, it, vi } from "vitest";
import { listAllRuns, updateRun } from "../src/core/tasks/runs.ts";
import { getTask, pauseTask } from "../src/core/tasks/tasks.ts";
import { abortInflightTurn } from "../src/runtime/sessions.ts";
import { stopRun } from "../src/server/routes/run-control.ts";

vi.mock("../src/core/tasks/runs.ts", () => ({ listAllRuns: vi.fn(), updateRun: vi.fn() }));
vi.mock("../src/core/tasks/tasks.ts", () => ({ getTask: vi.fn(), pauseTask: vi.fn() }));
vi.mock("../src/runtime/sessions.ts", () => ({ abortInflightTurn: vi.fn() }));

describe("stopping a ticket run", () => {
  beforeEach(() => {
    vi.resetAllMocks();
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
