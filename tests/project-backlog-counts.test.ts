// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { backlogCounts, refreshBacklogCounts } from "../src/ui/shell/backlog-counts.ts";

afterEach(() => vi.unstubAllGlobals());

it("coalesces sidebar requests and drops stale or unavailable counts", async () => {
  let resolve!: (response: Response) => void;
  const first = new Promise<Response>(done => { resolve = done; });
  const latest = { projects: { p: 2 }, unassigned: 1 };
  const fetcher = vi.fn().mockReturnValueOnce(first)
    .mockResolvedValueOnce(Response.json(latest)).mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", fetcher);
  refreshBacklogCounts();
  refreshBacklogCounts();
  refreshBacklogCounts();
  expect(fetcher).toHaveBeenCalledTimes(1);
  resolve(Response.json({ projects: { p: 30 }, unassigned: 7 }));
  await vi.waitFor(() => expect(backlogCounts()).toEqual(latest));
  expect(fetcher).toHaveBeenCalledTimes(2);
  refreshBacklogCounts();
  await vi.waitFor(() => expect(backlogCounts()).toBeNull());
});
