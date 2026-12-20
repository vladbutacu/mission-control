// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document, HTMLElement */
import { h } from "preact";
import { render } from "preact";
import { queries } from "../src/ui/data/queries.js";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginsPanel, pluginRemovalMessage, type AgentKitPluginState } from "../src/ui/features/settings/plugins.tsx";

const confirmMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@ui/overlays/confirm.js", () => ({ confirm: confirmMock }));

let root: HTMLElement;

function mount(): void {
  root = document.createElement("div");
  document.body.appendChild(root);
  act(() => render(h(PluginsPanel, {}), root));
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

const installed: AgentKitPluginState = {
  mode: "managed",
  installedVersion: "1.0.0",
  sharedVersion: null,
  affectedWorkflows: [{ id: "coding", name: "Ordinary coding" }],
  unavailableWorkflows: [{ id: "coding", name: "Ordinary coding" }],
  fingerprint: "fingerprint-1"
};

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  queries.clear();
  vi.unstubAllGlobals();
});

beforeEach(() => confirmMock.mockClear());

describe("AgentKit plugin settings", () => {
  it("checks for updates and applies the exact release against the current fingerprint", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(installed))
      .mockResolvedValueOnce(response({ ...installed, release: { version: "2.0.0", digest: "sha256:digest" } }))
      .mockResolvedValueOnce(response({ ...installed, installedVersion: "2.0.0", release: { version: "2.0.0", digest: "sha256:digest" } }));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    expect(root.textContent).toContain("Managed by Mission Control");
    expect(root.textContent).toContain("1.0.0");
    expect(root.textContent).toContain("1 workflow has unavailable AgentKit skill files");
    expect(root.textContent).toContain("Ordinary coding");

    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.includes("Check for updates"))!.click());
    await settle();
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Update")!.click());
    await settle();

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/plugins/agentkit",
      "/api/plugins/agentkit/check",
      "/api/plugins/agentkit/apply"
    ]);
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe("{}");
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({
      action: "update",
      fingerprint: "fingerprint-1",
      version: "2.0.0",
      digest: "sha256:digest"
    });
    expect(root.textContent).toContain("Installed version");
    expect(root.textContent).toContain("2.0.0");
    expect(root.querySelector('a[href="#/settings?section=skills"]')?.textContent).toContain("Skills");
  });

  it("keeps the last known state and shows the server error when checking fails", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(installed))
      .mockResolvedValueOnce(response({ error: "Release service is unavailable." }, 503));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.includes("Check for updates"))!.click());
    await settle();
    expect(root.textContent).toContain("1.0.0");
    expect(root.textContent).toContain("Release service is unavailable.");
  });

  it("updates from shared without changing the shared installation", async () => {
    const shared: AgentKitPluginState = {
      ...installed,
      mode: "shared",
      sharedVersion: "1.0.0",
      installedVersion: null,
      release: { version: "2.0.0", digest: "sha256:new" }
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(shared))
      .mockResolvedValueOnce(response({ ...shared, mode: "managed", installedVersion: "2.0.0" }));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    expect(root.textContent).toContain("The shared installation stays unchanged.");
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Update")!.click());
    await settle();
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      action: "update",
      fingerprint: "fingerprint-1",
      version: "2.0.0",
      digest: "sha256:new"
    });
  });

  it("does not offer an update when the available release is older", async () => {
    const newerInstalled = {
      ...installed,
      installedVersion: "2.0.0",
      release: { version: "1.9.9", digest: "sha256:old" }
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response(newerInstalled)));
    mount();
    await settle();
    expect([...root.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Update")).toBe(false);
    expect(root.textContent).not.toContain("Up to date");
  });

  it("offers a managed install when the shared selection no longer has an installed copy", async () => {
    const unavailableShared: AgentKitPluginState = {
      ...installed,
      mode: "shared",
      installedVersion: null,
      sharedVersion: null,
      release: { version: "2.0.0", digest: "sha256:new" }
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(unavailableShared))
      .mockResolvedValueOnce(response({ ...unavailableShared, mode: "managed", installedVersion: "2.0.0" }));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    expect(root.textContent).toContain("Shared AgentKit unavailable");
    expect(root.querySelector(".settings-plugin-menu")).toBeNull();
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Install")!.click());
    await settle();
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({ action: "install", version: "2.0.0" });
  });

  it("connects a shared copy without installing or updating it", async () => {
    const disconnected: AgentKitPluginState = {
      ...installed,
      mode: "disconnected",
      installedVersion: null,
      sharedVersion: "1.5.0",
      affectedWorkflows: []
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(disconnected))
      .mockResolvedValueOnce(response({ ...disconnected, mode: "shared" }));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Connect shared")!.click());
    await settle();
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ action: "connect", fingerprint: "fingerprint-1" });
  });

  it("offers shared connection only while disconnected", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response({ ...installed, sharedVersion: "1.5.0" })));
    mount();
    await settle();
    expect([...root.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Connect shared")).toBe(false);
  });

  it("confirms uninstall with the real dependent workflow names", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(installed))
      .mockResolvedValueOnce(response({ ...installed, mode: "disconnected", installedVersion: null }));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    act(() => root.querySelector<HTMLElement>(".settings-plugin-menu > summary")!.click());
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.includes("Uninstall from Mission Control"))!.click());
    await settle();
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("These workflows will lose a required AgentKit skill:"),
      listItems: ["Ordinary coding"]
    }));
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ action: "uninstall", fingerprint: "fingerprint-1" });
  });

  it("confirms disconnect and warns when dependent workflows are not known", async () => {
    const shared: AgentKitPluginState = {
      ...installed,
      mode: "shared",
      installedVersion: "1.0.0",
      sharedVersion: "1.0.0",
      affectedWorkflows: []
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(shared))
      .mockResolvedValueOnce(response({ ...shared, mode: "disconnected" }));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    act(() => root.querySelector<HTMLElement>(".settings-plugin-menu > summary")!.click());
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Disconnect")!.click());
    await settle();
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
      title: "Disconnect shared AgentKit?",
      message: expect.stringContaining("No dependent workflows are currently known")
    }));
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ action: "disconnect", fingerprint: "fingerprint-1" });
  });

  it("keeps the installed version and shows the server error when applying an update fails", async () => {
    const current = { ...installed, release: { version: "2.0.0", digest: "sha256:digest" } };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(current))
      .mockResolvedValueOnce(response({ error: "The installation changed. Refresh and retry." }, 409))
      .mockResolvedValueOnce(response({ error: "Status refresh failed." }, 503));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Update")!.click());
    await settle();
    expect(root.textContent).toContain("The installation changed. Refresh and retry.");
    const installedFact = [...root.querySelectorAll<HTMLElement>(".settings-fact-k")]
      .find((label) => label.textContent === "Installed version");
    expect(installedFact?.nextElementSibling?.textContent).toBe("1.0.0");
    expect(root.textContent).toContain("Not checked");
    expect([...root.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Update")).toBe(false);
  });

  it("refreshes a stale plugin preview and removes the old release choice", async () => {
    const checked = { ...installed, release: { version: "2.0.0", digest: "sha256:digest" } };
    const refreshed = { ...installed, fingerprint: "fingerprint-2" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(installed))
      .mockResolvedValueOnce(response(checked))
      .mockResolvedValueOnce(response({ error: "The plugin or affected workflows changed. Review them again." }, 409))
      .mockResolvedValueOnce(response(refreshed));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.includes("Check for updates"))!.click());
    await settle();
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Update")!.click());
    await settle();
    expect(root.textContent).toContain("The plugin or affected workflows changed. Review them again.");
    expect(root.querySelectorAll("button").length).toBeGreaterThan(0);
    expect([...root.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Update")).toBe(false);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/plugins/agentkit",
      "/api/plugins/agentkit/check",
      "/api/plugins/agentkit/apply",
      "/api/plugins/agentkit"
    ]);
  });

  it("offers a direct cleanup retry without asking for confirmation again", async () => {
    const cleanup: AgentKitPluginState = { ...installed, cleanupPending: true };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(cleanup))
      .mockResolvedValueOnce(response({ ...cleanup, cleanupPending: false }));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    expect([...root.querySelectorAll("button")].find((button) => button.textContent?.includes("Check for updates"))?.disabled).toBe(true);
    expect([...root.querySelectorAll("button")].some((button) => button.textContent?.includes("Uninstall from Mission Control"))).toBe(false);
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Retry cleanup")!.click());
    await settle();
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ action: "cleanup", fingerprint: "fingerprint-1" }));
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it("reloads cleanup state after a failed uninstall", async () => {
    const cleanup: AgentKitPluginState = { ...installed, mode: "disconnected", installedVersion: null, cleanupPending: true };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(installed))
      .mockResolvedValueOnce(response({ error: "The directory could not be removed." }, 502))
      .mockResolvedValueOnce(response(cleanup));
    vi.stubGlobal("fetch", fetchMock);
    mount();
    await settle();
    act(() => root.querySelector<HTMLElement>(".settings-plugin-menu > summary")!.click());
    act(() => [...root.querySelectorAll("button")].find((button) => button.textContent?.includes("Uninstall from Mission Control"))!.click());
    await settle();
    expect(root.textContent).toContain("The directory could not be removed.");
    expect([...root.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Retry cleanup")).toBe(true);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/plugins/agentkit",
      "/api/plugins/agentkit/apply",
      "/api/plugins/agentkit"
    ]);
  });

  it("names workflows that lose a required skill and warns when dependencies are unknown", () => {
    expect(pluginRemovalMessage(installed)).toContain("lose a required AgentKit skill");
    expect(pluginRemovalMessage({ ...installed, affectedWorkflows: [] })).toBe("No dependent workflows are currently known.");
  });
});
