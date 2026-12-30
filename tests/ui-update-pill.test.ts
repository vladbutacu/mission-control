// @vitest-environment happy-dom
/* global window, document, HTMLDialogElement, HTMLButtonElement */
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

it("waits for sign-in after Update now and reloads the original tab once", async () => {
  const { openUpdateModal } = await import("../src/ui/shell/update-pill.ts");
  document.body.innerHTML = '<dialog id="updateDialog"></dialog>';
  const before = {
    installed: "0.26.0", latest: "0.26.1", behind: true, canSelfUpdate: true,
    fetchedAt: null, lastUpdate: null
  };
  vi.useFakeTimers();
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json(before))
    .mockResolvedValueOnce(Response.json({ applying: true }))
    .mockResolvedValueOnce(new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } }))
    .mockResolvedValueOnce(Response.json({
      ...before, installed: "0.26.1", behind: false,
      lastUpdate: { result: "ok", from: "0.26.0", to: "0.26.1", at: "2026-12-30T11:36:20Z" }
    })));
  openUpdateModal(before);
  document.querySelector<HTMLButtonElement>("#updateNow")!.click();
  await vi.advanceTimersByTimeAsync(0);
  const message = document.querySelector("#updateModalStatus")!;
  expect(message.textContent).not.toContain("Installed");
  await vi.advanceTimersToNextTimerAsync();
  expect(message.textContent).toContain("sign in");
  expect(reload).not.toHaveBeenCalled();
  await vi.advanceTimersToNextTimerAsync();
  expect(reload).toHaveBeenCalledTimes(1);
});
