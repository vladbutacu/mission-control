// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { AutonomyJobRow } from "../src/ui/features/autonomy/page.tsx";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { api } from "../src/ui/data/api.ts";
import { bindJobReviewNavigation } from "../src/ui/features/autonomy/job-review-panel.tsx";

vi.mock("../src/ui/data/api.ts", () => ({ api: vi.fn(async () => ({ status: "unavailable" })) }));

it("opens the selected review from the navigation event and returns keyboard focus", async () => {
  const button = document.createElement("button");
  const dialog = document.createElement("dialog");
  dialog.id = "slideDialog";
  document.body.append(button, dialog);
  button.focus();
  const unbind = bindJobReviewNavigation();
  try {
    await act(async () => {
      document.dispatchEvent(new CustomEvent("harness:open-job", { detail: {
        id: "selected", projectId: "two", jobId: "same", label: "Two"
      } }));
    });
    await act(async () => {});
    expect(dialog.open).toBe(true);
    expect(api).toHaveBeenCalledWith("/api/autonomy/reviews/selected");
    expect(dialog.textContent).toContain("link is unavailable");
    await act(async () => {
      document.dispatchEvent(new CustomEvent("harness:open-job", { detail: {
        id: "other", projectId: "one", jobId: "same", label: "One"
      } }));
    });
    await act(async () => {});
    expect(dialog.textContent).toContain("One");
    expect(api).toHaveBeenCalledWith("/api/autonomy/reviews/other");
    await act(async () => { dialog.querySelector("button")!.click(); });
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(dialog.childElementCount).toBe(0);
  } finally {
    unbind();
    button.remove();
    dialog.remove();
  }
});

it("opens the row attempt before the tasks snapshot arrives", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const opened: unknown[] = [];
  const listener = (event: Event) => opened.push((event as CustomEvent).detail);
  document.addEventListener("harness:open-job", listener);
  try {
    act(() => render(h(AutonomyJobRow, { job: {
      id: "clickup-ticket-sync", reviewId: "row-attempt", title: "ClickUp ticket sync",
      description: "", schedule: "", status: "active", runMode: "automatic",
      approvalPolicy: "", scope: "harness", needsReview: true
    } }), host));
    const button = [...host.querySelectorAll("button")].find(item => item.textContent === "Review");
    expect(button).toBeDefined();
    button!.click();
    expect(opened).toEqual([expect.objectContaining({ id: "row-attempt", jobId: "clickup-ticket-sync" })]);
  } finally {
    document.removeEventListener("harness:open-job", listener);
    render(null, host);
    host.remove();
  }
});
