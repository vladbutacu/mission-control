/** @jsxImportSource preact */
/* global document, HTMLButtonElement */
// @vitest-environment happy-dom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { AboutSettings } from "../src/ui/features/settings/about.tsx";
import { checkForUpdates, openUpdateModal, type VersionStatus } from "../src/ui/shell/update-pill.ts";

const attempt = {
  id: "attempt-123", installation: "/app", from: "1.0.0", to: "1.1.0", mode: "now",
  stage: "installing", result: null, ownerPid: 123,
  startedAt: "2026-01-01T00:00:00Z", heartbeatAt: "2026-01-01T00:01:00Z",
  lastProgressAt: "2026-01-01T00:00:30Z", deadlineAt: "2026-01-01T00:20:00Z",
  diagnostic: null, candidate: null, progress: "terminal_build"
};
const status = { installed: "1.0.0", latest: "1.1.0", behind: true, canSelfUpdate: true,
  fetchedAt: null, lastUpdate: null, attempt } as unknown as VersionStatus;

afterEach(() => {
  document.querySelector("dialog")?.close();
  const root = document.querySelector("#root");
  if (root) act(() => render(null, root));
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

it("restores confirmed build progress in Settings and the dialog", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-01T00:02:00Z"));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(status)));
  document.body.innerHTML = '<div id="root"></div><dialog id="updateDialog"></dialog>';
  await act(async () => { render(<AboutSettings root="/root" />, document.querySelector("#root")!); });
  await vi.waitFor(() => expect(document.querySelector("#root")?.textContent).toContain("Building terminal"));
  openUpdateModal(status);
  expect(document.querySelector("dialog")?.textContent).toContain("Building terminal");
  expect(document.querySelector("dialog")?.textContent).toContain("1m 30s");
  expect(document.querySelector("dialog")?.textContent).toContain("Deadline");
});

it("shows a deadline failure and copies safe diagnostics before retrying", async () => {
  const failed = { ...status, attempt: { ...attempt, stage: "finished", result: "failed", diagnostic: "install_deadline" } } as unknown as VersionStatus;
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const fetcher = vi.fn(async () => Response.json({ applying: true, attempt }));
  vi.stubGlobal("fetch", fetcher);
  document.body.innerHTML = '<dialog id="updateDialog"></dialog>';
  openUpdateModal(failed);
  const dialog = document.querySelector("dialog")!;
  expect(dialog.textContent).toContain("timed out");
  expect(dialog.querySelector("#updateTitle")?.textContent).toBe("Update failed");
  expect(dialog.querySelector("#updateHint")?.hasAttribute("hidden")).toBe(true);
  expect(dialog.textContent).toContain("1.0.0");
  dialog.querySelector<HTMLButtonElement>("[data-update-copy]")!.click();
  await vi.waitFor(() => expect(writeText).toHaveBeenCalled());
  expect(writeText.mock.calls[0]?.[0]).toContain(".mission-control/update-logs/attempt-123.log");
  dialog.querySelector<HTMLButtonElement>("#updateNow")!.click();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith("/api/update/apply", expect.objectContaining({ method: "POST" })));
});

it("keeps a retry active when an earlier check returns the old failure", async () => {
  const failed = { ...status, attempt: { ...attempt, stage: "finished", result: "failed", diagnostic: "install_deadline" } } as unknown as VersionStatus;
  let finishCheck!: (response: Response) => void;
  let current = failed;
  const check = new Promise<Response>((resolve) => { finishCheck = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/version/check") return check;
    if (url === "/api/update/apply") {
      current = status;
      return Response.json({ applying: true, attempt });
    }
    return Response.json(current);
  }));
  document.body.innerHTML = '<div id="root"></div><dialog id="updateDialog"></dialog>';
  await act(async () => { render(<AboutSettings root="/root" />, document.querySelector("#root")!); });
  await vi.waitFor(() => expect(document.querySelector("#root")?.textContent).toContain("timed out"));
  const pending = checkForUpdates();
  openUpdateModal(failed);
  document.querySelector<HTMLButtonElement>("#updateNow")!.click();
  await vi.waitFor(() => expect(document.querySelector("#updateProgress")?.textContent).toContain("Building terminal"));
  finishCheck(Response.json(failed));
  await pending;
  expect(document.querySelector("#updateProgress")?.textContent).toContain("Building terminal");
  expect(document.querySelector<HTMLButtonElement>("#updateNow")?.disabled).toBe(true);
  await vi.waitFor(() => expect(document.querySelector("#root")?.textContent).toContain("Building terminal"));
});

it("offers the newer target, identifies the failed version and omits logs when the helper never started", async () => {
  const failed = { ...status, latest: "1.2.0", attempt: { ...attempt, stage: "finished",
    result: "failed", diagnostic: "spawn_failed" } } as unknown as VersionStatus;
  document.body.innerHTML = '<dialog id="updateDialog"></dialog>';
  openUpdateModal(failed);
  expect(document.querySelector("#updateTarget")?.textContent).toBe("1.2.0");
  expect(document.querySelector("#updateProgress")?.textContent).toContain("1.1.0");
  expect(document.querySelector("dialog")?.textContent).not.toContain("update-logs");
  expect(document.querySelector("dialog")?.textContent).toContain("could not start");
  vi.stubGlobal("navigator", { clipboard: { writeText: async () => { throw new Error("Denied"); } } });
  document.querySelector<HTMLButtonElement>("[data-update-copy]")!.click();
  await vi.waitFor(() => expect(document.querySelector("#updateModalStatus")?.textContent).toContain("spawn_failed"));
});

it("polls a mounted attempt through failure and replaces it on retry", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const failed = { ...status, attempt: { ...attempt, stage: "finished", result: "failed", diagnostic: "install_deadline" } };
  let current = status;
  const fetcher = vi.fn(async (url: string) => {
    if (url === "/api/update/apply") {
      current = { ...status, attempt: { ...status.attempt!, id: "retry-456" } };
      return Response.json({ applying: true, attempt: current.attempt });
    }
    return Response.json(current);
  });
  vi.stubGlobal("fetch", fetcher);
  document.body.innerHTML = '<div id="root"></div><dialog id="updateDialog"></dialog>';
  await act(async () => { render(<AboutSettings root="/root" />, document.querySelector("#root")!); });
  await vi.waitFor(() => expect(document.querySelector("#root")?.textContent).toContain("Building terminal"));
  openUpdateModal(status);
  current = failed as unknown as VersionStatus;
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  await vi.waitFor(() => expect(document.querySelector("#root")?.textContent).toContain("timed out"));
  expect(document.querySelector("#updateNow")?.textContent).toBe("Retry update");
  document.querySelector<HTMLButtonElement>("#updateNow")!.click();
  await vi.waitFor(() => expect(document.querySelector("#updateProgress")?.textContent).toContain("Building terminal"));
  expect(document.querySelector<HTMLButtonElement>("#updateNow")?.disabled).toBe(true);
  await vi.waitFor(() => expect(document.querySelector("#root")?.textContent).not.toContain("timed out"));
});

it("offers the new release after a previous successful update and submits the displayed target", async () => {
  const prior: VersionStatus = { ...status, installed: "1.1.0", latest: "1.2.0",
    attempt: { ...status.attempt!, stage: "finished", result: "ok" } };
  const fetcher = vi.fn(async () => Response.json(prior));
  vi.stubGlobal("fetch", fetcher);
  document.body.innerHTML = '<dialog id="updateDialog"></dialog>';
  openUpdateModal(prior);
  expect(document.querySelector("#updateTarget")?.textContent).toBe("1.2.0");
  document.querySelector<HTMLButtonElement>("#updateNow")!.click();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith("/api/update/apply",
    expect.objectContaining({ body: expect.stringContaining('"target":"1.2.0"') })));
});
