// @vitest-environment happy-dom
/* global document, HTMLSelectElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { FinalArtifactPanel } from "../src/ui/features/tasks/detail/workflow/panel/final-artifact.tsx";
import type { HarnessTask } from "../src/ui/app/types.ts";

const api = vi.hoisted(() => vi.fn());
vi.mock("@ui/data/api.js", () => ({ api }));
vi.mock("@ui/data/refresh.js", () => ({ requestRefresh: vi.fn() }));
vi.mock("@ui/overlays/toast.js", () => ({ errorToast: vi.fn(), toast: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("compares saved versions and submits feedback only for the current version", async () => {
  const prior = { version: 1, runId: "run-1", stepId: "analyze", file: "summary.md", status: "pending", createdAt: "2026-01-01" };
  const task = { id: "task-1", resolution: "completed", artifactHandoff: { ...prior, version: 2, runId: "run-2" },
    artifactHistory: [prior] } as unknown as HarnessTask;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(url.includes("run-1") ? "Old report" : "New report")));
  api.mockResolvedValue({});
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => render(h(FinalArtifactPanel, { task }), host));
  await vi.waitFor(() => expect(host.textContent).toContain("New report"));
  const selects = host.querySelectorAll("select");
  await act(async () => {
    selects[1]!.value = "1";
    selects[1]!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(host.textContent).toContain("Old report"));
  await act(async () => {
    (selects[0] as HTMLSelectElement).value = "1";
    selects[0]!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.textContent).not.toContain("Acknowledge version");
  await act(async () => {
    (selects[0] as HTMLSelectElement).value = "2";
    selects[0]!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(host.textContent).toContain("New report"));
  await act(async () => (Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Request changes")!).click());
  const field = host.querySelector("textarea")!;
  await act(async () => {
    field.value = "Cite the source";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await vi.waitFor(() => expect(api).toHaveBeenCalledWith("/api/tasks/task-1/request-artifact-changes", {
    method: "POST", body: JSON.stringify({ version: 2, feedback: "Cite the source" })
  }));
  await act(async () => render(null, host));
  host.remove();
});

it("reports an unavailable artifact and disables review decisions", async () => {
  const task = { id: "task-1", resolution: "completed", artifactHandoff: {
    version: 1, runId: "run-1", stepId: "analyze", file: "summary.md", status: "pending", createdAt: "2026-01-01"
  } } as unknown as HarnessTask;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
  const host = document.createElement("div");
  try {
    await act(async () => render(h(FinalArtifactPanel, { task }), host));
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("404"));
    expect([...host.querySelectorAll("button")].map(b => b.disabled)).toEqual([true, true]);
    expect(api).not.toHaveBeenCalled();
  } finally { act(() => render(null, host)); }
});
