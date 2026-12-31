// @vitest-environment happy-dom
/* global document, HTMLDialogElement, HTMLButtonElement */
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@ui/features/home/tool-conditions.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/ui/features/home/tool-conditions.ts")>(),
  startToolConditions: vi.fn()
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each(["automatic", "manual"])("shows a working update pill after the %s check", async (mode) => {
  const { renderAppBar } = await import("../src/ui/shell/layout.ts");
  const { startVersionPolling, checkForUpdates } = await import("../src/ui/shell/update-pill.ts");
  document.body.innerHTML = '<header id="appBar"></header><dialog id="updateDialog"></dialog>';
  renderAppBar();
  const search = document.querySelector("#paletteTrigger");
  expect(document.querySelector("#updatePill")).toBeNull();

  const fetchVersion = vi.fn(async () => Response.json({
    installed: "0.24.1", latest: "0.25.0", behind: true, canSelfUpdate: true,
    fetchedAt: "2026-12-28T10:00:00Z", lastUpdate: null
  }));
  vi.stubGlobal("fetch", fetchVersion);
  if (mode === "automatic") {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    startVersionPolling();
    expect(fetchVersion).toHaveBeenCalledWith("/api/version", expect.anything());
  } else {
    await checkForUpdates();
    expect(fetchVersion).toHaveBeenCalledWith("/api/version/check", expect.objectContaining({ method: "POST" }));
  }

  await vi.waitFor(() => expect(document.querySelector("#appBar #updatePill")?.textContent?.trim()).toBe("Update to v0.25.0"));
  expect(document.querySelector("#paletteTrigger")).toBe(search);
  document.querySelector<HTMLButtonElement>("#updatePill")!.click();
  expect(document.querySelector<HTMLDialogElement>("#updateDialog")?.open).toBe(true);
  expect(document.querySelector<HTMLButtonElement>("#updateNow")?.disabled).toBe(false);
});

it("shows the returned preparation attempt without restarting the current app", async () => {
  const { openUpdateModal } = await import("../src/ui/shell/update-pill.ts");
  document.body.innerHTML = '<dialog id="updateDialog"></dialog>';
  const before = {
    installed: "0.26.0", latest: "0.26.1", behind: true, canSelfUpdate: true,
    fetchedAt: null, lastUpdate: null
  };
  const attempt = {
    id: "abc", installation: "/app", from: "0.26.0", to: "0.26.1", mode: "now",
    stage: "installing", result: null, ownerPid: 123,
    startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(),
    lastProgressAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 1200000).toISOString(),
    diagnostic: null, candidate: null, progress: "database_build"
  };
  const fetcher = vi.fn(async (url: string) => Response.json(
    url === "/api/update/apply" ? { applying: true, attempt } : { ...before, attempt }
  ));
  vi.stubGlobal("fetch", fetcher);
  openUpdateModal(before);
  document.querySelector<HTMLButtonElement>("#updateNow")!.click();
  await vi.waitFor(() => expect(document.querySelector("#updateProgress")?.textContent).toContain("Building database"));
  expect(document.querySelector<HTMLButtonElement>("#updateNow")?.disabled).toBe(true);
  expect(fetcher).toHaveBeenCalledWith("/api/update/apply", expect.objectContaining({ method: "POST" }));
});
