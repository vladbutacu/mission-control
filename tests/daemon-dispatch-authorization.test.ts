import { expect, it } from "vitest";
import { mayDispatchTaskTurn } from "../src/daemon/dispatch-authorization.ts";
import type { HarnessTask } from "../src/core/types.ts";

const task = { id: "ticket", runId: "run-1" } as HarnessTask;

it("does not dispatch when Stop paused a nonstructured run during setup", () => {
  expect(mayDispatchTaskTurn({ ...task, pausedAt: new Date().toISOString() }, "run-1")).toBe(false);
});

it("does not dispatch a replacement run or a finished task", () => {
  expect(mayDispatchTaskTurn(task, "run-2")).toBe(false);
  expect(mayDispatchTaskTurn({ ...task, resolution: "completed" }, "run-1")).toBe(false);
  expect(mayDispatchTaskTurn(task, "run-1")).toBe(true);
});
