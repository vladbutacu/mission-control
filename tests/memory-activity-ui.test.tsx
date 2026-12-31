// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document, requestAnimationFrame */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { ui } from "../src/ui/app/state.ts";
import { initialState } from "../src/ui/demo/backend/backend.ts";
import { LiveRunPanel } from "../src/ui/features/tasks/detail/workflow/panel/activity.tsx";
import { subscribeRunEventStream } from "../src/ui/data/run-events.ts";

vi.mock("@ui/data/run-events.js", () => ({ subscribeRunEventStream: vi.fn(() => () => {}) }));

const panel = document.createElement("div");
afterEach(() => {
  render(null, panel);
  ui.data = null;
});

it.each([
  ["active", 1, 1],
  ["running", 30, 1],
  ["No activity", 30, 10]
] as const)("shows one project action in the %s status line", (status, duration, silence) => {
  const now = Date.now();
  ui.data = initialState(now);
  const task = ui.data.tasks.find(item => ui.data?.inflightTaskIds.includes(item.id))!;
  const label = "saving a project note";
  const current = ui.data.runs.find(run => run.id === task.runId && run.taskId === task.id)!;
  current.startedAt = new Date(now - duration * 60000).toISOString();
  const running = {
    ...task, currentActivity: label,
    startedAt: new Date(now - 360 * 60000).toISOString(),
    lastProgressAt: new Date(now - silence * 60000).toISOString()
  };
  act(() => render(<LiveRunPanel task={running} />, panel));
  const statusLine = panel.querySelector(".wf-live-meta")!.textContent!;
  expect(statusLine).toContain(status);
  expect(statusLine.split(label)).toHaveLength(2);
});

it.each([
  ["revision", "Read failed."],
  ["other", '{"outcome":"failure","text":"Read failed."}']
])("formats only planning outcomes in both live activity views for run %s", async (runId, expected) => {
  ui.data = initialState(Date.now());
  const task = { ...ui.data.tasks[0]!, runId, workflowRun: {
    workflowId: "code-feature", currentStepId: "plan_review", completedSteps: ["plan"],
    stepApprovals: {}, lastPlanningRunId: "revision"
  } };
  act(() => render(<LiveRunPanel task={task} />, panel));
  const emit = vi.mocked(subscribeRunEventStream).mock.calls.at(-1)![2];
  await act(async () => {
    emit({ type: "text_delta", seq: 1, at: task.createdAt, text: '{"outcome":"failure",' });
    emit({ type: "text_delta", seq: 2, at: task.createdAt, text: '"text":"Read failed."}' });
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  expect(panel.querySelector(".wf-activity-summary")?.textContent).toBe(expected);
  expect(panel.querySelector(".wf-activity-body")?.textContent).toBe(expected);
});
