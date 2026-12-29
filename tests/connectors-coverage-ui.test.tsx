// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectBacklog } from "../src/ui/features/projects/backlog.tsx";
import { refreshBacklogCounts } from "../src/ui/shell/backlog-counts.ts";

const host = document.createElement("div");
const api = vi.hoisted(() => vi.fn());
vi.mock("@ui/data/api.js", () => ({ api }));
vi.mock("@ui/shell/backlog-counts.js", () => ({ refreshBacklogCounts: vi.fn() }));

afterEach(() => {
  act(() => render(null, host));
  vi.resetAllMocks();
});

const retained = { key: "project-one", title: "Keep the booking", url: "https://github.com/acme/demo/issues/1",
  source: "github", labels: [], number: "1", readiness: "ready", ambiguousLink: true, checkedAt: "2026-01-02" };
const coverage = { complete: false, reason: "limit", continuation: "cursor-abc", nextPage: 6 };
function page(source = "github", status: typeof coverage | null = coverage) {
  return { items: [retained], page: 1, total: 1, count: 1, labels: [], size: 50,
    connections: [{ id: "work", source, coverage: status }] };
}
async function mount(projectId = "demo") {
  await act(async () => render(h(ProjectBacklog, { projectId, key: projectId }), host));
  await vi.waitFor(() => expect(host.textContent).toContain(retained.title));
}
async function click(text: string) {
  const match = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text);
  expect(match, text).toBeDefined();
  await act(async () => match!.click());
  await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
}

it.each(["github", "gitlab", "clickup"])("continues healthy %s slices, refreshes counts and reconciles closed issues", async source => {
  const fresh = { ...page(source, null), total: 0, count: 0, items: [] };
  api.mockResolvedValueOnce(page(source)).mockResolvedValueOnce({ coverage: { ...coverage, continuation: "next" } })
    .mockResolvedValueOnce({ coverage: { complete: true } }).mockResolvedValue(fresh);
  await mount();
  expect(host.textContent).toContain("Partial results");
  expect(host.textContent).toContain("Multiple linked tickets");
  expect(host.textContent).not.toContain("Start planning");
  await click("Continue sync");
  expect(api.mock.calls[1]?.[0]).toContain("continuation=cursor-abc");
  expect(api.mock.calls[2]?.[0]).toContain("continuation=next");
  expect(host.textContent).toContain("0 imports");
  expect(host.textContent).not.toContain(retained.title);
  expect(refreshBacklogCounts).toHaveBeenCalledOnce();
});

it.each(["repeated", "failure", "timeout", "issue-limit"])("keeps earlier work on %s and offers recovery", async reason => {
  api.mockResolvedValueOnce(page("github", { ...coverage, reason })).mockRejectedValueOnce(Error("Provider unavailable"))
    .mockResolvedValue(page());
  await mount();
  await click("Retry sync");
  expect(host.textContent).toContain("Provider unavailable");
  expect(host.textContent).toContain(retained.title);
});

it("stops a stalled cursor and re-reads authoritative coverage", async () => {
  api.mockResolvedValueOnce(page()).mockResolvedValueOnce({ coverage }).mockResolvedValueOnce({ coverage })
    .mockResolvedValue(page("github", null));
  await mount();
  await click("Continue sync");
  expect(host.textContent).toContain("did not advance");
  expect(host.textContent).toContain("Sync here");
});

it("rejects a response without coverage", async () => {
  api.mockResolvedValueOnce(page()).mockResolvedValueOnce([]).mockResolvedValue(page());
  await mount();
  await click("Continue sync");
  expect(host.textContent).toContain("verify issue coverage");
});

it("does not continue the prior account after leaving its backlog", async () => {
  const late = Promise.withResolvers<unknown>();
  api.mockResolvedValueOnce(page()).mockReturnValueOnce(late.promise).mockResolvedValue(page("gitlab", null));
  await mount();
  await click("Continue sync");
  await mount("other");
  await act(async () => late.resolve({ coverage }));
  expect(api.mock.calls.filter(([url]) => url.includes("/import"))).toHaveLength(1);
});

it("shows 31 issues and starts only the chosen verified item across three providers", async () => {
  const items = Array.from({ length: 31 }, (_, i) => ({ ...retained, title: i ? "Task " + i : retained.title,
    number: String(i + 1), key: String(i), startKey: "start" + i, connectionId: "gh", ambiguousLink: false,
    readiness: i === 1 ? "blocked" : i === 2 ? "unverified" : "ready" }));
  const connections = ["github", "gitlab", "clickup"].map(source => ({ id: source, source, coverage: null }));
  api.mockResolvedValueOnce({ ...page(), items, total: 31, count: 31, connections }).mockResolvedValue({ id: "local" });
  await mount();
  expect(host.querySelectorAll(".backlog-list > li")).toHaveLength(31);
  const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent === "Start planning");
  expect(buttons.slice(0, 3).map(b => b.disabled)).toEqual([false, true, true]);
  expect(api).toHaveBeenCalledTimes(1);
  await click("Start planning");
  expect(api).toHaveBeenCalledWith("/api/connectors/gh/issues/start", {
    method: "POST", body: JSON.stringify({ key: "start0", expectedProjectId: "demo" })
  });
  expect(host.textContent).toContain("Open ticket");
});
