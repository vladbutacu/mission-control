// @vitest-environment happy-dom
/* global document */
import { act } from "preact/test-utils";
import { h, render } from "preact";
import { afterEach, expect, it, vi } from "vitest";
import { SkillEvaluation } from "../src/ui/features/tasks/detail/skill-evaluation.tsx";
import { ui } from "../src/ui/app/state.ts";
import type { HarnessTask } from "../src/ui/app/types.ts";
import { api } from "../src/ui/data/api.ts";

vi.mock("../src/ui/data/api.ts", () => ({ api: vi.fn() }));
const host = document.createElement("div");
document.body.append(host);
afterEach(() => { act(() => render(null, host)); vi.mocked(api).mockReset(); });
function button(name: string) {
  const value = [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === name);
  if (!value) throw Error("Missing " + name);
  return value;
}
it("reviews matched cases and criteria before starting an evaluation", async () => {
  ui.data = { ...ui.data!, projects: [{ id: "p", name: "Project", repoPath: "/tmp/p", status: "active",
    executionBudget: { attempts: 4, elapsedMs: 20000, unknownCost: "block" }, createdAt: "", updatedAt: "" }] };
  const task = { id: "proposal", description: "- **Kind:** skill\n- **Target:** `skills/planning/SKILL.md`\nEvidence runs: source-1", resolution: undefined } as HarnessTask;
  vi.mocked(api).mockResolvedValueOnce(null).mockResolvedValueOnce({ cases: [{ id: "case-one", sourceRunId: "source-2" }, { id: "case-two", sourceRunId: "source-3" }],
    baseline: "old binding", model: "model", effort: "medium", isolation: "abcdef123456", budget: { attempts: 4, elapsedMs: 20000 },
    criteria: "All required checks pass." });
  await act(async () => render(h(SkillEvaluation, { task }), host));
  expect(host.textContent).toContain("Evaluate proposed skill");
  const project = host.querySelector("select")!;
  await act(async () => { project.value = "p"; project.dispatchEvent(new Event("change", { bubbles: true })); });
  const candidate = host.querySelector("textarea")!;
  await act(async () => { candidate.value = "candidate binding"; candidate.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => button("Review held out sample").click());
  expect(host.textContent).toContain("old binding");
  expect(host.textContent).toContain("All required checks pass.");
  expect(host.textContent).toContain("source-2");
  expect(host.textContent).not.toContain("complete");
  expect(api).toHaveBeenLastCalledWith("/api/proposals/proposal/skill-evaluation/prepare", expect.objectContaining({ method: "POST" }));
  vi.mocked(api).mockResolvedValueOnce({ state: "running" }).mockResolvedValueOnce({ id: "evaluation", proposalId: "proposal",
    projectId: "p", candidate: "candidate binding", baseline: "old binding", model: "model", effort: "medium", isolation: "abcdef123456", budget: { attempts: 4, elapsedMs: 20000 }, caseIds: ["case-one", "case-two"],
    state: "complete", grade: "inconclusive", mode: "live",
    base: [{ caseId: "case-one", passed: false, failures: 1, interventions: null, retries: null, elapsedMs: 40, cost: null }],
    next: [{ caseId: "case-one", passed: true, failures: 0, interventions: 1, retries: 2, elapsedMs: 30, cost: 0.02 }] });
  await act(async () => button("Run matched evaluation").click());
  await act(async () => await new Promise(resolve => setTimeout(resolve, 0)));
  expect(host.textContent).toContain("complete · inconclusive · live evaluation");
  expect(host.textContent).toContain("2 cases");
  expect(host.querySelector('[role="region"][tabindex="0"] table')).toBeTruthy();
  expect(host.textContent).toContain("Baseline interventions");
  expect(host.textContent).toContain("Candidate interventions");
  expect(host.textContent).toContain("Unknown");
  expect(host.textContent).toContain("$0.02");
});
