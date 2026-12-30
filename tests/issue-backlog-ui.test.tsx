// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { HarnessTask } from "../src/ui/app/types.ts";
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

const ticket: HarnessTask = {
  id: "local", title: "Ticket", description: "## Request", agent: "codex", source: "github",
  links: [], targets: [], messages: [], createdAt: "2026-12-29T04:05:06Z", updatedAt: "2026-12-29T04:05:06Z"
};
const linked: HarnessTask = { ...ticket, upstream: { provider: "github", id: "1", url: "https://github.com/acme/demo/issues/1" } };

it("updates the linked ticket when a synced prerequisite reopens", async () => {
  const { TicketProperties } = await import("../src/ui/features/tasks/detail/workflow/panel/ticket-properties.tsx");
  const row = { source: "github", labels: ["P1"], readiness: "ready", blockers: [], description: "Duplicate request", integrationNotes: ["- Integrate later"] };
  api.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, labels: ["P0"], readiness: "blocked",
    blockers: [{ id: "2", state: "open", url: "https://github.com/acme/demo/issues/2" }] });
  await act(async () => render(h(TicketProperties, { task: linked }), host));
  await act(async () => Promise.resolve());
  expect(host.textContent).toContain("P1");
  expect(host.textContent).not.toContain("Ready");
  expect(host.textContent).not.toContain("Source details");
  expect(host.textContent).not.toContain("Duplicate request");
  await act(async () => { document.dispatchEvent(new Event("harness:backlog-invalidated")); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(host.textContent).toContain("P0");
  expect(host.textContent).toContain("Blocked");
  expect(host.textContent).toContain("Integrate later");
  expect(host.querySelector("a")?.textContent).toBe("#2");
});

it("shows linked labels once in Properties and removes the row when labels disappear", async () => {
  const { TicketProperties } = await import("../src/ui/features/tasks/detail/workflow/panel/ticket-properties.tsx");
  const { TicketHeader } = await import("../src/ui/features/tasks/detail/header.tsx");
  const { ticketSignal } = await import("../src/ui/features/tasks/detail/signal-state.ts");
  api.mockResolvedValueOnce({ labels: ["P1", "bug"], description: "Duplicate request" }).mockResolvedValueOnce({ labels: [] });
  await act(async () => render(h("div", {},
    h(TicketHeader, { task: linked, routing: null, signal: ticketSignal(linked), onOpenDetails: vi.fn() }),
    h(TicketProperties, { task: linked })
  ), host));
  await act(async () => Promise.resolve());
  expect(api).toHaveBeenCalledTimes(1);
  const header = host.querySelector("header")!;
  expect(header.textContent).toContain("Open in GitHub");
  expect(header.textContent).toContain("Request and details");
  expect(header.textContent).not.toMatch(/Source details|Duplicate request|P1/);
  expect(host.querySelectorAll(".tk-facts .badge")).toHaveLength(2);
  expect(host.textContent).toContain("Labels");
  await act(async () => { document.dispatchEvent(new Event("harness:backlog-invalidated")); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(host.textContent).not.toContain("Labels");
  expect(host.textContent).not.toContain("P1");
});

it("keeps stale checks out of Properties and does not fetch for unlinked tickets", async () => {
  const { TicketProperties } = await import("../src/ui/features/tasks/detail/workflow/panel/ticket-properties.tsx");
  await act(async () => render(h(TicketProperties, { task: ticket }), host));
  expect(api).not.toHaveBeenCalled();
  api.mockResolvedValueOnce({ labels: ["bug"], priority: "P1", readiness: "unverified", stale: true, blockers: [] });
  await act(async () => render(h(TicketProperties, { task: linked }), host));
  await act(async () => Promise.resolve());
  expect(host.textContent).toContain("PriorityP1");
  expect(host.textContent).not.toContain("Unverified");
  expect(host.textContent).not.toContain("Dependency check needs refresh");
});
