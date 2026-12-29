// @vitest-environment happy-dom
/* global document, HTMLInputElement, HTMLTextAreaElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { ContractDialog, supportsContract } from "../src/ui/features/tasks/detail/contract-dialog.tsx";
import type { HarnessTask, WorkflowSummary } from "../src/ui/app/types.ts";

const host = document.createElement("div");
document.body.append(host);
afterEach(() => act(() => render(null, host)));

function field(label: string) {
  const match = [...host.querySelectorAll("label")].find(el => el.textContent === label);
  if (!match) throw Error("Missing " + label);
  return host.querySelector<HTMLInputElement | HTMLTextAreaElement>("#" + match.htmlFor)!;
}
function fill(label: string, value: string) {
  const element = field(label);
  act(() => { element.value = value; element.dispatchEvent(new Event("input", { bubbles: true })); });
}
function button(label: string) {
  return [...host.querySelectorAll("button")].find(el => el.textContent?.trim() === label)!;
}

it("edits and validates a contract with stable criteria and explicit exceptions", async () => {
  const approve = vi.fn();
  act(() => render(h(ContractDialog, { onClose: vi.fn(), onApprove: approve }), host));
  fill("Criterion 1 description", "Preserve data");
  fill("Allowed paths", "src/**\ntests/**");
  fill("Protected paths", "src/secrets/**");
  fill("Required verification", "npm test");
  act(() => button("Add exception").click());
  fill("Exception 1 path", "src/secrets/example.ts");
  fill("Exception 1 reason", "Update fixture");
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(approve).toHaveBeenCalledWith({ version: 1, criteria: [{ id: "C1", description: "Preserve data" }],
    allowedPaths: ["src/**", "tests/**"], protectedPaths: ["src/secrets/**"], verification: ["npm test"],
    exceptions: [{ path: "src/secrets/example.ts", reason: "Update fixture" }] });
});

it("prefills an existing contract and rejects invalid paths before approval", async () => {
  const approve = vi.fn();
  const contract = { version: 1 as const, criteria: [{ id: "DATA", description: "Keep data" }],
    allowedPaths: ["src/**"], protectedPaths: [], verification: ["npm test"], exceptions: [] };
  act(() => render(h(ContractDialog, { initial: contract, onClose: vi.fn(), onApprove: approve }), host));
  expect(field("Criterion 1 ID").value).toBe("DATA");
  fill("Allowed paths", "../outside");
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(approve).not.toHaveBeenCalled();
  expect(host.textContent).toContain("repository-relative");
});

it("offers contracts only for a matching workflow with a repository implementation step", () => {
  const task = { workflowRun: { workflowId: "code", executionPolicy: { version: 1, reviewPreference: "plan_and_final" },
    reviewPolicy: { implementationStepId: "implement" } } } as unknown as HarnessTask;
  const workflow = { id: "code", steps: { implement: { kind: "agent_turn", modifiesRepo: true } } } as unknown as WorkflowSummary;
  expect(supportsContract(task, workflow)).toBe(true);
  expect(supportsContract(task, { ...workflow, id: "other" })).toBe(false);
  expect(supportsContract(task, { ...workflow, steps: { implement: { ...workflow.steps["implement"]!, modifiesRepo: false } } })).toBe(false);
  expect(supportsContract({ ...task, workflowRun: undefined }, workflow)).toBe(false);
});
