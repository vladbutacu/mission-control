// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectBacklog } from "../src/ui/features/projects/backlog.tsx";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@ui/data/api.js", () => ({ api }));
vi.mock("@ui/app/router.js", () => ({ navigate: vi.fn() }));
vi.mock("@ui/shell/backlog-counts.js", () => ({ refreshBacklogCounts: vi.fn(), backlogCounts: {} }));
vi.mock("../src/ui/features/projects/source-assignments.tsx", () => ({ SourceAssignments: () => null }));
const host = document.createElement("div");
afterEach(() => { act(() => render(null, host)); vi.resetAllMocks(); });
it("starts only verified ready rows and opens the returned ticket", async () => {
  const base = { source: "github", connectionId: "gh", labels: ["P1"], checkedAt: "2026-12-29T04:05:06Z",
    url: "https://github.com/acme/demo/issues/1", startKey: "key", blockers: [], integrationNotes: [] };
  const page = { items: [
    { ...base, key: "a", number: "1", title: "Ready", readiness: "ready" },
    { ...base, key: "b", number: "2", title: "Blocked", readiness: "blocked", blockers: [{ id: "1", state: "open", url: base.url }] },
    { ...base, key: "c", number: "3", title: "Unknown", readiness: "unverified" }
  ], labels: ["P1"], count: 3, total: 3, size: 50, page: 1, connections: [] };
  api.mockImplementation(async (path: string, options?: { method?: string }) => options?.method === "POST" ? { id: "local" } : page);
  await act(async () => render(h(ProjectBacklog, { projectId: "demo" }), host));
  await act(async () => Promise.resolve());
  const starts = [...host.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent === "Start planning");
  expect(starts).toHaveLength(3);
  expect(starts.map(button => button.disabled)).toEqual([false, true, true]);
  await act(async () => starts[0]!.click());
  await act(async () => Promise.resolve());
  expect(api.mock.calls.some(([path, options]) => path.includes("/issues/start") && options.method === "POST" &&
    JSON.parse(options.body).expectedProjectId === "demo")).toBe(true);
  expect(host.textContent).toContain("Open ticket");
});

it("updates the linked ticket when a synced prerequisite reopens", async () => {
  const { LinkedIssueDetails } = await import("../src/ui/features/tasks/detail/linked-issue.tsx");
  const row = { source: "github", labels: ["P1"], readiness: "ready", blockers: [], integrationNotes: ["- Integrate later"] };
  api.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, labels: ["P0"], readiness: "blocked",
    blockers: [{ id: "2", state: "open", url: "https://github.com/acme/demo/issues/2" }] });
  await act(async () => render(h(LinkedIssueDetails, { taskId: "local" }), host));
  await act(async () => Promise.resolve());
  expect(host.textContent).toContain("P1");
  await act(async () => { document.dispatchEvent(new Event("harness:backlog-invalidated")); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(host.textContent).toContain("P0");
  expect(host.textContent).toContain("Blocked");
  expect(host.textContent).toContain("Integrate later");
  expect(host.querySelector("a")?.textContent).toBe("#2");
});
