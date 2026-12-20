// @vitest-environment happy-dom
/* global document, location, HTMLButtonElement */
import { render } from "preact";
import { afterEach, expect, it, vi } from "vitest";
import { metricsReport } from "../src/core/metrics/report.ts";
import { ui } from "../src/ui/app/state.ts";
import { renderMetrics } from "../src/ui/features/metrics/page.tsx";

const report = metricsReport([], [], new Map(), { from: "2026-10-10", to: "2026-10-11", tz: "UTC" });
const root = document.createElement("main");
root.id = "viewContent";
document.body.append(root);

afterEach(() => {
  render(null, root);
  vi.unstubAllGlobals();
});

it("reuses the current filter's report on return and retains it during a failed refresh", async () => {
  ui.view = "metrics";
  location.hash = "#/metrics?range=7";
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(report)).mockReturnValueOnce(delayed)
    .mockResolvedValueOnce(Response.json(report));
  vi.stubGlobal("fetch", fetcher);
  renderMetrics();
  await vi.waitFor(() => expect(root.textContent).toContain("No runs yet"));
  render(null, root);
  renderMetrics();
  expect(root.textContent).toContain("No runs yet");
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  finish(Response.json({ error: "Offline" }, { status: 503 }));
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("Offline"));
  expect(root.textContent).toContain("No runs yet");
  root.querySelector<HTMLButtonElement>("button")!.click();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeNull());
});

it("isolates filters, ignores superseded requests and refreshes the active report on live changes", async () => {
  ui.view = "metrics";
  location.hash = "#/metrics?range=30";
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(report)).mockReturnValueOnce(delayed)
    .mockResolvedValueOnce(Response.json(report)).mockResolvedValueOnce(Response.json(report));
  vi.stubGlobal("fetch", fetcher);
  renderMetrics();
  await vi.waitFor(() => expect(root.textContent).toContain("No runs yet"));
  location.hash = "#/metrics?range=90";
  renderMetrics();
  expect(root.textContent).not.toContain("No runs yet");
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  location.hash = "#/metrics?range=30";
  renderMetrics();
  expect(root.textContent).toContain("No runs yet");
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  finish(Response.json({ error: "Obsolete" }, { status: 503 }));
  await vi.waitFor(() => expect(root.querySelector("button")?.textContent).toBe("Refresh"));
  renderMetrics();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4));
  expect(fetcher.mock.calls[3]?.[0]).toContain("range=30");
  expect(root.textContent).not.toContain("Obsolete");
});
