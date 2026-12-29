// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { ReviewTeamPanel } from "../src/ui/features/tasks/detail/workflow/panel/review-team.tsx";
import type { HarnessTask } from "../src/ui/app/types.ts";

const api = vi.hoisted(() => vi.fn());
vi.mock("../src/ui/data/api.ts", () => ({ api }));

it("shows model, cost and evidence before saving only the preview reference", async () => {
  const root = document.createElement("div");
  const task = { id: "ticket", workflowRun: { workflowId: "code-feature-v3", completedSteps: [] } } as unknown as HarnessTask;
  const config = { version: 1, maxConcurrency: 2, roles: ["Correctness", "Test coverage"].map(label => ({
    id: label, label, model: { name: "Reviewer model" }, instructions: "Inspect this diff",
    permittedEvidence: ["Candidate diff"], skills: ["code-review"], estimatedCost: { billing: "included" },
  })) };
  api.mockResolvedValueOnce({ config, ref: "verified" }).mockResolvedValueOnce(config);
  try {
    await act(async () => render(h(ReviewTeamPanel, { task }), root));
    expect(api).not.toHaveBeenCalled();
    const click = async (label: string) => act(async () => {
      [...root.querySelectorAll("button")].find(b => b.textContent === label)!.click();
    });
    await click("Preview review team");
    for (const text of ["Correctness", "Test coverage", "Reviewer model", "included", "Candidate diff", "code-review"]) {
      expect(root.textContent).toContain(text);
    }
    await click("Use both reviewers");
    expect(api).toHaveBeenLastCalledWith("/api/tasks/ticket/review-team", { method: "POST", body: '{"ref":"verified"}' });
    expect(root.textContent).not.toContain("Use both reviewers");
  } finally { render(null, root); }
});
