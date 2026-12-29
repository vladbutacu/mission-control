// @vitest-environment happy-dom
/* global document, HTMLSelectElement, HTMLButtonElement, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectBacklog } from "../src/ui/features/projects/backlog.tsx";

const { api, navigate } = vi.hoisted(() => ({ api: vi.fn(), navigate: vi.fn() }));
vi.mock("@ui/data/api.js", () => ({ api }));
vi.mock("@ui/app/router.js", () => ({ navigate }));
vi.mock("@ui/shell/backlog-counts.js", () => ({ refreshBacklogCounts: vi.fn() }));
const host = document.createElement("div");
afterEach(() => {
  act(() => render(null, host));
  vi.resetAllMocks();
});

const row = { key: "one", source: "github", title: "Repair", number: "14", labels: ["bug"],
  url: "https://github.com/acme/demo/issues/14", taskId: "local", checkedAt: "2026-12-29T04:05:06Z" };
const fixture = { items: [row], labels: ["bug"], count: 51, total: 51, size: 50, page: 1,
  connections: [{ id: "gh", source: "github" }] };
const show = async (projectId: string) => {
  await act(async () => render(h(ProjectBacklog, { projectId }), host));
  await act(async () => Promise.resolve());
};
const click = async (label: string) => {
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent === label);
  await act(async () => button!.click());
  await act(async () => Promise.resolve());
};

it("remembers a filtered page, opens linked work and shows the verified source without starting", async () => {
  api.mockImplementation(async (path: string) => ({ ...fixture, page: path.includes("page=2") ? 2 : 1 }));
  await show("demo");
  const input = host.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    input.value = "Repair";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Next");
  await click("Open ticket");
  expect(navigate).toHaveBeenCalledWith("task", "local");
  act(() => render(null, host));
  await show("demo");
  expect(host.querySelector("input")?.value).toBe("Repair");
  expect(api.mock.calls.at(-1)?.[0]).toContain("page=2");
  expect(api.mock.calls.every(([, options]) => !options.method)).toBe(true);
  expect(host.querySelector("a")?.href).toBe(row.url);
  expect(host.querySelector("a")?.textContent).toBe("GitHub #14");
  expect(host.textContent).not.toContain("Start");
});

it("stops a failed slice immediately and shows its error while keeping cached results", async () => {
  api.mockImplementation(async (path: string) => path.includes("/import")
    ? { coverage: { complete: false, reason: "timeout", continuation: "retry" } } : fixture);
  await show("sync");
  await click("Sync here");
  expect(api.mock.calls.filter(([url]) => url.includes("/import"))).toHaveLength(1);
  expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/incomplete/i);
  expect(host.textContent).toContain("Repair");
});

it("offers retry instead of a permanent loading state after a read failure", async () => {
  api.mockRejectedValueOnce(new Error("Repointed")).mockResolvedValue(fixture);
  await show("retry");
  expect(host.textContent).not.toContain("Loading");
  await click("Retry");
  expect(host.textContent).toContain("Repair");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("continues with other accounts after a failed sync without retrying the failed slice", async () => {
  vi.mocked(api).mockResolvedValueOnce({ items: [], total: 0, count: 0, labels: [], page: 1, size: 50,
    connections: [{ id: "gh", source: "github" }, { id: "gl", source: "gitlab" }] })
    .mockResolvedValueOnce({ coverage: { complete: false, reason: "timeout", continuation: "same" } })
    .mockResolvedValueOnce({ coverage: { complete: true, reason: "complete", continuation: null } })
    .mockResolvedValue({ items: [], total: 0, count: 0, labels: [], page: 1, size: 50, connections: [] });
  await show("multiple");
  await act(async () => {
    const selector = host.querySelector<HTMLSelectElement>("select[aria-label='Sync account']")!;
    selector.value = "~all";
    selector.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Sync here");
  await vi.waitFor(() => expect(host.textContent).toContain("Sync is incomplete"));
  const calls = vi.mocked(api).mock.calls.map(call => String(call[0])).filter(path => path.includes("/import"));
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain("incremental=1");
  expect(calls[1]).toContain("/gl/import");
});

it("resumes a cached partial scan from Backlog without reporting a false empty state", async () => {
  const coverage = { complete: false, reason: "timeout", continuation: "cursor", nextPage: 1 };
  api.mockResolvedValueOnce({ ...fixture, items: [], total: 0, count: 0, connections: [{ id: "gh", source: "github", coverage }] })
    .mockResolvedValueOnce({ coverage: { complete: true, reason: "complete", continuation: null } })
    .mockResolvedValue(fixture);
  await show("partial");
  expect(host.textContent).toContain("Partial results");
  expect(host.textContent).not.toContain("No matching imports");
  expect(host.textContent).not.toContain("0 imports");
  await click("Retry sync");
  expect(api.mock.calls[1]?.[0]).toContain("continuation=cursor");
  await vi.waitFor(() => expect(host.textContent).toContain("Repair"));
});

it("coalesces a search into one projection and keeps its query", async () => {
  api.mockResolvedValue(fixture);
  await show("type");
  const input = host.querySelector<HTMLInputElement>("input")!;
  for (const q of ["a", "ab", "abc"]) {
    await act(async () => {
      input.value = q;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  expect(api).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  expect(api.mock.calls[1]?.[0]).toContain("search=abc");
});

it("makes duplicate local links visible without choosing a ticket", async () => {
  api.mockResolvedValue({ ...fixture, items: [{ ...row, taskId: undefined, ambiguousLink: true }] });
  await show("duplicates");
  expect(host.textContent).toContain("Multiple linked tickets");
  expect(host.textContent).not.toContain("Open ticket");
});

it("requires explicit account selection before a multi-account sync", async () => {
  const page = { ...fixture, connections: [{ id: "one", source: "github" }, { id: "two", source: "github" }] };
  api.mockResolvedValueOnce(page).mockResolvedValueOnce({ coverage: { complete: true } }).mockResolvedValue(page);
  await show("separate");
  const account = host.querySelector("select[aria-label='Sync account']");
  expect(account).toBeTruthy();
  await act(async () => {
    account!.querySelectorAll("option")[2]!.selected = true;
    account!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Sync here");
  const posts = api.mock.calls.map(([url]) => url).filter(v => v.includes("/import"));
  expect(posts).toHaveLength(1);
  expect(posts[0]).toContain("/two/import");
});
