// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { changedLines, PlanQueueRow } from "../src/ui/features/home/plan-queue-row.tsx";
import type { HarnessTask } from "../src/core/types.ts";

const actions = vi.hoisted(() => ({ approve: vi.fn(), request: vi.fn(), refresh: vi.fn(), navigate: vi.fn() }));
vi.mock("../src/ui/features/tasks/detail/workflow/panel/step-actions.ts", () => ({
  approvePlanVersion: actions.approve, requestPlanChanges: actions.request
}));
vi.mock("@ui/data/refresh.js", () => ({ requestRefresh: actions.refresh }));
vi.mock("@ui/app/router.js", () => ({ navigate: actions.navigate }));

const host = document.createElement("div");
document.body.append(host);
function task(version = 2): HarnessTask {
  return { id: "t1", title: "Fix login", projectId: "p1", workflowRun: {
    currentStepId: "gate", reviewPolicy: { gateStepId: "gate", planningStepId: "plan", revision: 1,
      openDecision: "Choose an approach", uncertainty: "Check migration" },
    planDecision: { version, policyRevision: 1, status: "pending" },
    planArtifacts: [
      { version: 1, stepId: "plan", content: "# Plan\nOld scope" },
      { version: 2, stepId: "plan", content: "# Plan\nNew scope" }
    ],
    planReviews: [{ version: 2, verdict: "approved", findings: "Check the tests" }]
  } } as unknown as HarnessTask;
}
async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent?.includes(label));
  if (!button) throw Error("Missing " + label);
  await act(async () => { button.click(); });
}
afterEach(() => { act(() => render(null, host)); vi.resetAllMocks(); });
it("shows the current scope, changes and findings and approves the displayed version once", async () => {
  let finish!: (ok: boolean) => void;
  actions.approve.mockReturnValue(new Promise<boolean>(resolve => { finish = resolve; }));
  act(() => render(h(PlanQueueRow, { task: task(), project: "Example" }), host));
  await click("Fix login");
  expect(host.textContent).toContain("New scope");
  expect(host.textContent).toContain("Old scope");
  expect(host.textContent).toContain("Check the tests");
  expect(host.textContent).toContain("Choose an approach");
  const approve = [...host.querySelectorAll("button")].find(b => b.textContent === "Approve plan")!;
  act(() => { approve.click(); approve.click(); });
  expect(actions.approve).toHaveBeenCalledTimes(1);
  expect(actions.approve).toHaveBeenCalledWith("t1", 2);
  await act(async () => finish(true));
});
it("requires feedback, keeps it after failure and rejects stale versions", async () => {
  actions.request.mockResolvedValue(false);
  act(() => render(h(PlanQueueRow, { task: task() }), host));
  await click("Fix login");
  await click("Request changes");
  const field = host.querySelector("textarea")!;
  expect(field).toBeTruthy();
  expect([...host.querySelectorAll("button")].find(b => b.textContent === "Send changes")?.disabled).toBe(true);
  act(() => { field.value = "Add tests"; field.dispatchEvent(new Event("input", { bubbles: true })); });
  await click("Send changes");
  expect(actions.request).toHaveBeenCalledWith("t1", 2, "Add tests");
  expect(host.querySelector("textarea")?.value).toBe("Add tests");
  const revised = task(3);
  revised.workflowRun!.planArtifacts!.push({ version: 3, stepId: "plan", content: "Third scope" } as never);
  act(() => render(h(PlanQueueRow, { task: revised }), host));
  expect(host.textContent).toContain("The plan changed");
  expect([...host.querySelectorAll("button")].find(b => b.textContent === "Use current version")).toBeTruthy();
  expect([...host.querySelectorAll("button")].find(b => b.textContent === "Approve plan")?.disabled).toBe(true);
});
it("never offers approval for missing plan content", async () => {
  const missing = task();
  missing.workflowRun!.planArtifacts = [];
  act(() => render(h(PlanQueueRow, { task: missing }), host));
  await click("Fix login");
  expect(host.textContent).toContain("not available");
  expect(host.textContent).not.toContain("Approve plan");
});

it("keeps the disclosure keyboard accessible and allows a failed request to be retried", async () => {
  actions.request.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  act(() => render(h(PlanQueueRow, { task: task() }), host));
  const toggle = host.querySelector("button")!;
  toggle.focus();
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await click("Fix login");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector("#" + toggle.getAttribute("aria-controls"))).toBeTruthy();
  await click("Request changes");
  const field = host.querySelector("textarea")!;
  act(() => { field.value = "Include migration"; field.dispatchEvent(new Event("input", { bubbles: true })); });
  await click("Send changes");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Refresh");
  expect(field.value).toBe("Include migration");
  await click("Send changes");
  expect(actions.request).toHaveBeenCalledTimes(2);
  expect(actions.request).toHaveBeenLastCalledWith("t1", 2, "Include migration");
  expect(document.activeElement?.tagName).not.toBe("TEXTAREA");
});
it("removes the plan transport wrapper from the displayed scope", async () => {
  const wrapped = task();
  wrapped.workflowRun!.planArtifacts![1]!.content = "<proposed_plan>New scope</proposed_plan>";
  act(() => render(h(PlanQueueRow, { task: wrapped }), host));
  await click("Fix login");
  expect(host.querySelector(".home-plan-content")?.textContent).toBe("New scope");
});

it("keeps a revised plan actionable when the previous decision completes late", async () => {
  let finish!: (ok: boolean) => void;
  actions.approve.mockReturnValue(new Promise<boolean>(resolve => { finish = resolve; }));
  act(() => render(h(PlanQueueRow, { task: task() }), host));
  await click("Fix login");
  await click("Approve plan");
  const revised = task(3);
  revised.workflowRun!.planArtifacts!.push({ version: 3, stepId: "plan", content: "Third scope" } as never);
  act(() => render(h(PlanQueueRow, { task: revised }), host));
  await act(async () => finish(true));
  expect(host.textContent).toContain("Third scope");
  expect([...host.querySelectorAll("button")].find(b => b.textContent === "Approve plan")?.disabled).toBe(false);
});
it("highlights reordered steps and repeated lines", () => {
  expect(changedLines("A\nB", "B\nA")).toEqual({ added: ["A"], removed: ["A"] });
  expect(changedLines("A", "A\nA")).toEqual({ added: ["A"], removed: [] });
});
it("focuses the persistent Home heading after the final decision", async () => {
  const heading = document.createElement("h1");
  heading.id = "home-queue-heading";
  heading.tabIndex = -1;
  document.body.append(heading);
  actions.approve.mockResolvedValue(true);
  try {
    act(() => render(h(PlanQueueRow, { task: task() }), host));
    await click("Fix login");
    await click("Approve plan");
    expect(document.activeElement).toBe(heading);
  } finally { heading.remove(); }
});
