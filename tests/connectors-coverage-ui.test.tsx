// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { IssueDiscoveryPanel } from "../src/ui/features/connectors/issue-discovery-panel.tsx";
import { refreshBacklogCounts } from "../src/ui/shell/backlog-counts.ts";
import type { DiscoveryCoverage } from "../src/shared/connector-coverage.ts";

const host = document.createElement("div");
const api = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
const errorToast = vi.hoisted(() => vi.fn());
vi.mock("@ui/data/api.js", () => ({ api }));
vi.mock("@ui/shell/backlog-counts.js", () => ({ refreshBacklogCounts: vi.fn() }));
vi.mock("@ui/overlays/toast.js", () => ({ toast, errorToast }));

afterEach(() => {
  act(() => render(null, host));
  vi.resetAllMocks();
});

const retained = { key: "project-one", title: "Keep the booking", url: "https://github.com/acme/demo/issues/1" };
const coverage: DiscoveryCoverage = {
  complete: false, issueLimit: false, reason: "timeout", continuation: "cursor-abc", nextPage: 6
};
async function mount(provider: "github" | "gitlab" | "clickup" = "github", connectionId = "work") {
  await act(async () => render(h(IssueDiscoveryPanel, { key: connectionId, connectionId, provider, disabled: false }), host));
  await vi.waitFor(() => expect(host.textContent).not.toContain("Loading "));
}
function button(text: string) {
  const match = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text);
  expect(match, text).toBeDefined();
  return match!;
}

it("retains earlier issues and offers a retry from the failed page", async () => {
  api.mockResolvedValueOnce({ coverage, items: [retained] });
  await mount();
  expect(host.querySelector("[role=status]")?.textContent).toContain("timed out");
  expect(host.textContent).toContain(retained.title);
  expect(api).toHaveBeenCalledWith("/api/connectors/work/issues?coverage=1");
  api.mockResolvedValueOnce({ items: [retained], coverage: {
    ...coverage, complete: true, reason: "complete", nextPage: null, continuation: null
  } });
  await act(async () => button("Retry sync").click());
  await vi.waitFor(() => expect(host.textContent).not.toContain("Syncing…"));
  expect(api).toHaveBeenLastCalledWith("/api/connectors/work/import?coverage=1&incremental=1&continuation=cursor-abc", { method: "POST" });
  expect(host.textContent).not.toContain("Partial");
  expect(host.querySelectorAll("a")).toHaveLength(1);
  expect(button("Sync issues").disabled).toBe(false);
  expect(host.querySelector("[role=status]")?.textContent).toContain("Sync complete");
  expect(toast).not.toHaveBeenCalled();
});

it("continues an empty partial scan without announcing success or a false empty state", async () => {
  const page = { items: [], coverage: { ...coverage, reason: "limit" } };
  api.mockResolvedValueOnce(page);
  await mount("gitlab");
  expect(host.textContent).toContain("Partial results");
  expect(host.textContent).not.toContain("No discovered");
  api.mockResolvedValueOnce({ ...page, coverage: { ...coverage, reason: "repeated" } });
  await act(async () => button("Continue sync").click());
  await vi.waitFor(() => expect(host.textContent).toContain("repeated"));
  await vi.waitFor(() => expect(button("Retry sync").disabled).toBe(false));
  expect(toast).not.toHaveBeenCalled();
});

it("keeps a stalled scan distinct from a failed page", async () => {
  api.mockResolvedValueOnce({ items: [retained], coverage: {
    ...coverage, issueLimit: false, reason: "repeated", nextPage: 1, continuation: "retry"
  } });
  await mount();
  expect(host.textContent).toContain("provider repeated");
  expect(host.textContent).toContain(retained.title);
  expect(button("Retry sync").disabled).toBe(false);
  expect(host.textContent).not.toContain("Continue sync");
});

it("keeps the previous page when a continuation fails", async () => {
  api.mockResolvedValueOnce({ items: [retained], coverage });
  await mount();
  api.mockRejectedValueOnce(new Error("Service unavailable"));
  await act(async () => button("Retry sync").click());
  await vi.waitFor(() => expect(errorToast).toHaveBeenCalledOnce());
  expect(host.textContent).toContain(retained.title);
  await vi.waitFor(() => expect(button("Retry sync").disabled).toBe(false));
  expect(toast).not.toHaveBeenCalled();
});

it("refuses an array with no coverage on a forge and keeps ClickUp unchanged", async () => {
  api.mockResolvedValueOnce([]);
  await mount();
  expect(host.textContent).toContain("Could not load issues");
  expect(host.textContent).not.toContain("No discovered issues");
  api.mockResolvedValueOnce([]);
  await mount("clickup", "queue");
  expect(api).toHaveBeenLastCalledWith("/api/connectors/queue/issues");
  expect(host.textContent).toContain("No discovered tasks");
  expect(button("Sync tasks").disabled).toBe(false);
});

it("loads a newer cached scan without replaying an obsolete continuation", async () => {
  api.mockResolvedValueOnce({ items: [retained], coverage });
  await mount();
  api.mockRejectedValueOnce(new Error("Discovery changed."))
    .mockResolvedValueOnce({ items: [retained], coverage: { ...coverage, continuation: "cursor-new", reason: "limit" } });
  await act(async () => button("Retry sync").click());
  await vi.waitFor(() => expect(api).toHaveBeenLastCalledWith("/api/connectors/work/issues?coverage=1"));
  await vi.waitFor(() => expect(button("Continue sync").disabled).toBe(false));
  expect(api.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it("ignores an earlier account's late sync after switching accounts", async () => {
  api.mockResolvedValueOnce({ items: [retained], coverage });
  await mount();
  let resolve!: (value: unknown) => void;
  api.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await act(async () => button("Retry sync").click());
  api.mockResolvedValueOnce({ items: [], coverage: null });
  await mount("github", "personal");
  await act(async () => {
    resolve({ items: [retained], coverage: {
      ...coverage, complete: true, reason: "complete", nextPage: null, continuation: null
    } });
    await Promise.resolve();
  });
  expect(host.textContent).not.toContain(retained.title);
  expect(toast).not.toHaveBeenCalled();
});

it("replaces the successful sync message when a later scan is partial", async () => {
  api.mockResolvedValueOnce({ coverage: null, items: [] });
  await mount();
  api.mockResolvedValueOnce({ items: [retained], coverage: {
    ...coverage, complete: true, reason: "complete", nextPage: null, continuation: null
  } });
  await act(async () => button("Sync issues").click());
  await vi.waitFor(() => expect(host.querySelector("[role=status]")?.textContent).toContain("Sync complete"));
  expect(host.querySelector("h3")?.textContent).toBe("Open issues · 1");
  api.mockResolvedValueOnce({ items: [retained], coverage });
  await act(async () => button("Sync issues").click());
  await vi.waitFor(() => expect(host.textContent).toContain("Partial results"));
  expect(host.textContent).not.toContain("Sync complete");
  expect(host.textContent).not.toContain("Open issues · 1");
  expect(toast).not.toHaveBeenCalled();
});

it("can restart a changed multi-page scan without reusing its obsolete cursor", async () => {
  api.mockResolvedValueOnce({ coverage: { ...coverage, reason: "failure" }, items: [retained] });
  await mount("gitlab");
  expect(button("Retry sync").disabled).toBe(false);
  api.mockResolvedValueOnce({ items: [retained], coverage: {
    ...coverage, complete: true, reason: "complete", nextPage: null, continuation: null
  } });
  await act(async () => button("Start over").click());
  await vi.waitFor(() => expect(host.textContent).toContain("Sync complete"));
  expect(api).toHaveBeenLastCalledWith("/api/connectors/work/import?coverage=1&incremental=1", { method: "POST" });
  expect(host.textContent).toContain(retained.title);
  expect(host.textContent).not.toContain("Start over");
});

it("automatically continues healthy slices and stops on a stalled position", async () => {
  api.mockResolvedValueOnce({ items: [], coverage: null });
  await mount();
  const first = { ...coverage, reason: "limit", continuation: "first", position: { resourcePage: 1, resourceIndex: 0, issuePage: 2 } };
  api.mockResolvedValueOnce({ items: [retained], coverage: first })
    .mockResolvedValueOnce({ items: [retained], coverage: { ...first, continuation: "second" } });
  await act(async () => button("Sync issues").click());
  await vi.waitFor(() => expect(errorToast).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledWith("/api/connectors/work/import?coverage=1&incremental=1&continuation=first", { method: "POST" });
  expect(api.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
  expect(host.textContent).not.toContain("Sync complete");
});

it("announces the full verified total after incremental slices and refreshes the sidebar", async () => {
  api.mockResolvedValueOnce({ items: [], coverage: null });
  await mount();
  api.mockResolvedValueOnce({ items: [retained], coverage: { ...coverage, reason: "limit" } })
    .mockResolvedValueOnce({ items: [{ ...retained, key: "two", title: "Another" }], coverage: {
      ...coverage, complete: true, reason: "complete", nextPage: null, continuation: null
    } });
  await act(async () => button("Sync issues").click());
  await vi.waitFor(() => expect(host.textContent).toContain("Sync complete. 2 open issues."));
  expect(refreshBacklogCounts).toHaveBeenCalledOnce();
});

it("refreshes the sidebar after a ClickUp sync", async () => {
  api.mockResolvedValueOnce([]);
  await mount("clickup");
  api.mockResolvedValueOnce([]);
  await act(async () => button("Sync tasks").click());
  await vi.waitFor(() => expect(refreshBacklogCounts).toHaveBeenCalledOnce());
});

it("reconciles an issue closed during a paused scan before announcing the total", async () => {
  const complete = { ...coverage, complete: true, reason: "complete", nextPage: null, continuation: null };
  api.mockResolvedValueOnce({ items: [{ ...retained, fetchedThisScan: true }], coverage });
  await mount();
  api.mockResolvedValueOnce({ items: [], coverage: complete, total: 0 })
    .mockResolvedValueOnce({ items: [], coverage: complete });
  await act(async () => button("Retry sync").click());
  await vi.waitFor(() => expect(host.textContent).toContain("Sync complete. 0 open issues."));
  expect(host.textContent).not.toContain(retained.title);
  expect(host.querySelector("h3")?.textContent).toBe("Open issues · 0");
});

it("does not offer Start work for ambiguous links", async () => {
  api.mockResolvedValueOnce({ items: [{ ...retained, ambiguousLink: true }], coverage });
  await mount();
  expect(host.textContent).toContain("Multiple linked tickets");
  expect(host.textContent).not.toContain("Start work");
});
