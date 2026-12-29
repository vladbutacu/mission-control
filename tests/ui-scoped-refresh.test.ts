import { afterEach, expect, it, vi } from "vitest";
import type { StateScope } from "../src/ui/app/scopes.ts";
import type { AppState } from "../src/ui/app/types.ts";
import { createScopedRefresh } from "../src/ui/data/scoped-refresh.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function page(data: unknown, part = 0, next: string | null = null, snapshot = "one") {
  return Response.json({ snapshot, part, data, next });
}

const tasks = { tasks: [], inflightTaskIds: [], interactiveSessions: [] };

function setup() {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  let state = { workflows: [], tasks: [{ id: "old" }], intakeSession: { id: "old" }, runs: [] } as unknown as AppState;
  const apply = vi.fn((next: AppState, _scopes: StateScope[]) => { state = next; });
  const full = vi.fn(async () => {});
  const refresh = createScopedRefresh(() => state, apply, full);
  return { refresh, fetcher, full, apply, current: () => state };
}

it("coalesces task events without sending task IDs and replaces deleted values", async () => {
  const { refresh, fetcher, full, current } = setup();
  const runs = current().runs;
  fetcher.mockResolvedValueOnce(page(tasks));
  refresh.schedule(["task:abc:messages"]);
  refresh.schedule(["tasks", "intake"]);
  await vi.advanceTimersByTimeAsync(500);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/state/scopes?scope=tasks&scope=intake"]);
  expect(current().tasks).toEqual([]);
  expect(current()).not.toHaveProperty("intakeSession");
  expect(current().runs).toBe(runs);
  expect(full).not.toHaveBeenCalled();
});

it("publishes a large snapshot once, in order, using only the opaque cursor for continuations", async () => {
  const { refresh, fetcher, apply, current } = setup();
  const rows = Array.from({ length: 205 }, (_, i) => ({ id: String(i) }));
  fetcher.mockResolvedValueOnce(page({ ...tasks, tasks: rows.slice(0, 100) }, 0, "a+&"))
    .mockResolvedValueOnce(page({ tasks: rows.slice(100, 200) }, 1, "b"))
    .mockResolvedValueOnce(page({ tasks: rows.slice(200) }, 2));
  refresh.schedule(["tasks"]);
  await vi.advanceTimersByTimeAsync(500);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    "/api/state/scopes?scope=tasks", "/api/state/scopes?cursor=a%2B%26", "/api/state/scopes?cursor=b"
  ]);
  expect(current().tasks).toEqual(rows);
  expect(apply).toHaveBeenCalledTimes(1);
});

it.each(["expired", "repeated", "swapped", "skipped"])("retries %s pages without exposing a partial result", async fault => {
  const { refresh, fetcher, apply, current, full } = setup();
  const old = current();
  fetcher.mockResolvedValueOnce(page(tasks, 0, "next"))
    .mockResolvedValueOnce(fault === "expired" ? new Response(null, { status: 409 }) :
      page({ tasks: [] }, fault === "skipped" ? 2 : 1, fault === "repeated" ? "next" : null,
        fault === "swapped" ? "other" : "one"))
    .mockResolvedValueOnce(page({ ...tasks, memoryPages: [] }));
  refresh.schedule(["tasks"]);
  await vi.advanceTimersByTimeAsync(200);
  expect(current()).toBe(old);
  expect(apply).not.toHaveBeenCalled();
  refresh.schedule(["memory"]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetcher.mock.calls[2]?.[0]).toBe("/api/state/scopes?scope=tasks&scope=memory");
  expect(current().tasks).toEqual([]);
  expect(apply).toHaveBeenCalledTimes(1);
  expect(full).not.toHaveBeenCalled();
});

it("discards a superseded response before debounce expires and retains every distinct scope", async () => {
  const { refresh, fetcher, apply, current, full } = setup();
  let resolve!: (response: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce(page({ ...tasks, memoryPages: [], runs: [], autonomyJobs: [] }));
  refresh.schedule(["tasks", "memory"]);
  await vi.advanceTimersByTimeAsync(150);
  refresh.schedule(["task:x", "runs"]);
  resolve(page({ ...tasks, tasks: [{ id: "stale" }], memoryPages: [] }));
  await vi.advanceTimersByTimeAsync(500);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    "/api/state/scopes?scope=tasks&scope=memory", "/api/state/scopes?scope=tasks&scope=runs"
  ]);
  expect(current().tasks).toEqual([]);
  expect(apply).toHaveBeenCalledTimes(2);
  expect(apply.mock.calls[0]?.[0].tasks).toEqual([{ id: "old" }]);
  expect(apply.mock.calls[0]?.[1]).toEqual(["memory"]);
  expect(full).not.toHaveBeenCalled();
});

it("drops disconnected pages and drains changes received during resync", async () => {
  const { refresh, fetcher, apply, full, current } = setup();
  let resolve!: (response: Response) => void;
  fetcher.mockResolvedValueOnce(page(tasks, 0, "a"))
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce(page({ memoryPages: [] }));
  refresh.schedule(["tasks"]);
  await vi.advanceTimersByTimeAsync(150);
  refresh.schedule(["runs"]);
  refresh.reset();
  refresh.schedule(["all"]);
  refresh.schedule(["memory"]);
  resolve(page({ tasks: [] }, 1));
  await vi.advanceTimersByTimeAsync(1000);
  expect(current().tasks).toEqual([{ id: "old" }]);
  expect(fetcher.mock.calls[2]?.[0]).toBe("/api/state/scopes?scope=memory");
  expect(apply).toHaveBeenCalledTimes(1);
  expect(full).toHaveBeenCalledTimes(1);
});

it("recognizes shared indicators in chrome and tasks while a request is in flight", async () => {
  const { refresh, fetcher, apply, current } = setup();
  let resolve!: (response: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce(page({ ...tasks, projects: [] }));
  refresh.schedule(["chrome"]);
  await vi.advanceTimersByTimeAsync(150);
  refresh.schedule(["tasks"]);
  resolve(page({ projects: [{ id: "older" }], inflightTaskIds: ["obsolete"], interactiveSessions: [] }));
  await vi.advanceTimersByTimeAsync(500);
  expect(apply).toHaveBeenCalledTimes(1);
  expect(current().projects).toEqual([]);
  expect(current().inflightTaskIds).toEqual([]);
});

it("retains the last good connector state when a response is incomplete", async () => {
  const { refresh, fetcher, apply, current } = setup();
  const old = current();
  fetcher.mockResolvedValueOnce(page({}));
  refresh.schedule(["connectors"]);
  await vi.advanceTimersByTimeAsync(200);
  expect(current()).toBe(old);
  expect(apply).not.toHaveBeenCalled();
});

it("publishes memory during continuous activity and bounds follow-up requests", async () => {
  const { refresh, fetcher, apply, current, full } = setup();
  let active = true;
  fetcher.mockImplementation(async () => {
    if (active && fetcher.mock.calls.length <= 20) refresh.schedule(["task:x:activity"]);
    return page({ ...tasks, memoryPages: [{ id: "new" }], tasks: [{ id: active ? "older" : "latest" }] });
  });
  refresh.schedule(["tasks", "memory"]);
  await vi.advanceTimersByTimeAsync(350);
  expect(current().memoryPages).toEqual([{ id: "new" }]);
  expect(fetcher.mock.calls.length).toBeLessThanOrEqual(2);
  expect(apply.mock.calls[0]?.[0].tasks).toEqual([{ id: "old" }]);
  active = false;
  await vi.advanceTimersByTimeAsync(500);
  expect(current().tasks).toEqual([{ id: "latest" }]);
  expect(full).not.toHaveBeenCalled();
});

it("routes task activity to the task list without replacing the detail activity update", async () => {
  const { scopesForView } = await import("../src/ui/app/scopes.ts");
  const { refresh, fetcher, apply } = setup();
  fetcher.mockResolvedValueOnce(page(tasks));
  refresh.schedule(["task:x:activity"]);
  await vi.advanceTimersByTimeAsync(150);
  const scopes = apply.mock.calls[0]![1];
  expect(scopesForView(scopes, "tasks")).toContain("tasks");
  expect(scopesForView(scopes, "task")).toEqual(["task:x:activity"]);
  const review = { id: "one", jobId: "cleanup", label: "Cleanup" };
  expect(scopesForView(scopes, "task", [review], undefined)).toEqual(["task:x:activity", "chrome"]);
  expect(scopesForView(scopes, "task", [review], [{ ...review }])).toEqual(["task:x:activity"]);
  expect(scopesForView(scopes, "task", [review], [{ ...review, projectId: "p" }])).toContain("chrome");
});

it("publishes complete snapshots during continuous task events and drains the tail", async () => {
  const { refresh, fetcher, apply, current } = setup();
  let n = 0;
  fetcher.mockImplementation(async () => {
    if (++n <= 5) refresh.schedule([`task:${n}`]);
    return page({ ...tasks, tasks: [{ id: String(n) }] });
  });
  refresh.schedule(["tasks"]);
  await vi.advanceTimersByTimeAsync(750);
  expect(apply.mock.calls.length).toBeGreaterThanOrEqual(2);
  await vi.advanceTimersByTimeAsync(300);
  expect(current().tasks).toEqual([{ id: "6" }]);
});
