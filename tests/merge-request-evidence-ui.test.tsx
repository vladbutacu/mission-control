// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { RevisionPanel } from "../src/ui/shared/components/revision-panel.tsx";
const api = vi.hoisted(() => vi.fn());
vi.mock("@ui/data/api.js", () => ({ api }));

it("shows stale evidence separately and refreshes on demand", async () => {
  const host = document.createElement("div");
  const entry = { head: "1234567890", repository: "github.com/a/b", target: "main", checkedAt: "2026-01-02",
    local: "passed", automated: "pending", trusted: "superseded", human: "failed", ci: { state: "failed", failures: ["lint"] } };
  api.mockResolvedValueOnce({ history: [entry], error: "Rate limited" }).mockResolvedValueOnce({ history: [entry] });
  await act(async () => render(h(RevisionPanel, { id: "one", url: "https://github.com/a/b/pull/2" }), host));
  await vi.waitFor(() => expect(host.textContent).toContain("Stale"));
  await act(async () => host.querySelector("button")!.click());
  await vi.waitFor(() => expect(host.textContent).not.toContain("Stale"));
  expect(host.textContent).toContain("lint");
  expect(host.textContent).toContain("superseded");
  expect(api).toHaveBeenLastCalledWith("/api/tasks/one/revision-evidence", { method: "POST" });
  act(() => render(null, host));
});

it("loads missing evidence on expansion and links directly to the failed check", async () => {
  const host = document.createElement("div");
  const url = "https://github.com/a/b/actions/runs/12";
  api.mockReset().mockResolvedValueOnce({ history: [] }).mockResolvedValueOnce({ history: [
    { head: "1234567890", repository: "github.com/a/b", checkedAt: "2026-01-02",
      ci: { state: "failed", failures: ["lint"], links: [url] } }
  ] });
  await act(async () => render(h(RevisionPanel, { id: "two", url: "https://github.com/a/b/pull/2" }), host));
  expect(api).toHaveBeenCalledTimes(1);
  await act(async () => {
    const details = host.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  await vi.waitFor(() => expect(host.querySelector('a[href="' + url + '"]')?.textContent).toBe("lint"));
  expect(api).toHaveBeenCalledTimes(2);
  act(() => render(null, host));
});
