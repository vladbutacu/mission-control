// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { ui } from "../src/ui/app/state.ts";
import { initialState } from "../src/ui/demo/backend/backend.ts";
import { LiveRunPanel } from "../src/ui/features/tasks/detail/workflow/panel/activity.tsx";

vi.mock("@ui/data/run-events.js", () => ({ subscribeRunEventStream: () => () => {} }));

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
  const running = {
    ...task, currentActivity: label,
    startedAt: new Date(now - duration * 60000).toISOString(),
    lastProgressAt: new Date(now - silence * 60000).toISOString()
  };
  act(() => render(<LiveRunPanel task={running} />, panel));
  const statusLine = panel.querySelector(".wf-live-meta")!.textContent!;
  expect(statusLine).toContain(status);
  expect(statusLine.split(label)).toHaveLength(2);
});
