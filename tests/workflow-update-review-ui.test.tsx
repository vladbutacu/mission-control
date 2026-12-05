// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document, HTMLButtonElement */
import { readFileSync } from "node:fs";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { api } from "../src/ui/data/api.ts";
import { WorkflowUpdates } from "../src/ui/features/workflows/update-review.tsx";

vi.mock("../src/ui/data/api.ts", () => ({ api: vi.fn() }));

const original = readFileSync("tests/fixtures/bugfix-v0.8.yml", "utf8");
const shipped = readFileSync("workflows/bugfix.yml", "utf8");

it.each(["keep", "reset"] as const)("previews a shipped workflow before %s", async (action) => {
  let pending = true;
  const onReplaced = vi.fn();
  const request = vi.mocked(api);
  request.mockReset();
  request.mockImplementation(async (route) => {
    if (route === "/api/runtime-assets") return { migration: { pendingReview: { workflows: pending ? ["bugfix"] : [] } } };
    if (route.endsWith("/diff")) return { runtimeBody: original, bundledBody: shipped, priorBundledBody: null };
    if (route.endsWith("/" + action)) {
      pending = false;
      return {};
    }
    throw new Error("Unexpected route " + route);
  });
  const root = document.createElement("div");
  document.body.append(root);
  function button(label: string): HTMLButtonElement | undefined {
    return Array.from(root.querySelectorAll("button")).find((item) => item.textContent?.trim() === label);
  }
  async function click(label: string): Promise<void> {
    await vi.waitFor(() => expect(button(label)).toBeDefined());
    const target = button(label);
    await act(async () => target?.click());
  }
  try {
    await act(async () => render(h(WorkflowUpdates, { names: new Map([["bugfix", "Bugfix"]]), onReplaced }), root));
    await click("Review Bugfix update");
    const dialog = root.querySelector("dialog[open]");
    await vi.waitFor(() => expect(dialog?.textContent).toContain("Approval is required → Approval may be requested"));
    expect(dialog?.textContent).toContain("skips automatic updates");
    expect(dialog?.textContent).toContain("back up your current workflow");
    expect(dialog?.querySelector("del")?.textContent).toBeTruthy();
    expect(dialog?.querySelector("ins")?.textContent).toBeTruthy();
    await click("Cancel");
    expect(request.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
    await click("Review Bugfix update");
    if (action === "keep") {
      await click("Keep my version");
    } else {
      await click("Replace with shipped version");
      expect(request.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
      await click("Confirm replacement");
    }
    expect(request).toHaveBeenCalledWith(`/api/runtime-assets/workflow/bugfix/${action}`, { method: "POST" });
    await vi.waitFor(() => expect(button("Review Bugfix update")).toBeUndefined());
    expect(onReplaced).toHaveBeenCalledTimes(action === "reset" ? 1 : 0);
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("reports routing changes alongside other changes to the same step", async () => {
  const { compareWorkflowUpdate } = await import("../src/ui/features/workflows/update-comparison.ts");
  const changedRoute = shipped.replace("changes_requested: fix", "changes_requested: investigate");
  const { changes } = compareWorkflowUpdate(original, changedRoute);
  expect(changes).toContain("Review profile · Default → Code review");
  expect(changes).toContain("Changes what happens after the Review step.");
});
