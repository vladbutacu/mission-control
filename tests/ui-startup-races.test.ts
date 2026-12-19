// @vitest-environment happy-dom
/* global document, window, HTMLButtonElement */
import { expect, it, vi } from "vitest";
import { navigate } from "../src/ui/app/router.ts";
import { VIEW_REGISTRY, type ViewRegistryEntry } from "../src/ui/app/registry.ts";
import { ui } from "../src/ui/app/state.ts";
import { connectStateEvents } from "../src/ui/data/events.ts";

vi.mock("@ui/data/events.js", () => ({ connectStateEvents: vi.fn(), onConnectionChange: vi.fn() }));
vi.mock("@ui/shell/update-pill.js", () => ({ startVersionPolling: vi.fn(), bindUpdatePill: vi.fn(), updatePillHtml: () => "" }));

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it("hydrates cold controls without losing focus and drops an older project import", async () => {
  document.body.innerHTML = '<header id="appBar"></header><nav id="appRail"></nav><main id="viewContent"></main><dialog id="paletteDialog"></dialog>';
  window.location.hash = "#/assistant";
  const projects = ["a", "b"].map(id => ({ id, name: id }));
  const task = { id: "ticket", title: "Synthetic work", projectId: "a", blockedReason: "Review" };
  const page = { snapshot: "a", part: 0, next: null, data: { tasks: [task], inflightTaskIds: [], interactiveSessions: [] } };
  const imported = pending<ViewRegistryEntry>();
  const interrupted = pending<ViewRegistryEntry>();
  let unavailable = false;
  const mount = vi.fn();
  const load = vi.spyOn(VIEW_REGISTRY, "project")
    .mockReturnValueOnce(imported.promise)
    .mockResolvedValueOnce({ render: mount })
    .mockRejectedValueOnce(new Error("Module unavailable"))
    .mockReturnValueOnce(interrupted.promise);
  const cold = pending<Response>();
  const last = pending<Response>();
  const next = pending<Response>();
  let requests = 0;
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/state/shell") return unavailable ? Response.error() : Response.json({ theme: "light", projects });
    if (path.includes("scope=settings")) return Response.json({
      ...page, data: { projects, workflows: [], agents: [], editors: [], settings: { theme: "dark" } }
    });
    if (path === "/api/workflows") return Response.json([]);
    if (path.includes("scope=tasks")) {
      requests++;
      if (requests === 1) return cold.promise;
      if (requests === 2) return Response.json(page);
      if (requests === 3) return last.promise;
      return requests === 4 ? next.promise : Response.json(page);
    }
    return Response.json({});
  }));
  try {
    await import("../src/ui/app/bootstrap.ts");
    await vi.waitFor(() => expect(requests).toBe(1));
    expect(document.querySelector(".status-pills")?.textContent).not.toContain("All clear");
    document.dispatchEvent(new Event("harness:open-palette"));
    const input = document.querySelector("input")!;
    input.value = "Synthetic";
    input.dispatchEvent(new Event("input"));
    input.setSelectionRange(2, 4);
    cold.resolve(Response.json(page));
    await vi.waitFor(() => expect(document.querySelector(".palette-list")?.textContent).toContain(task.title));
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 4]);
    input.value = "theme";
    input.dispatchEvent(new Event("input"));
    input.setSelectionRange(1, 3);
    vi.mocked(connectStateEvents).mock.calls[0]![0](["settings"]);
    await vi.waitFor(() => expect(ui.theme).toBe("dark"));
    expect.soft(document.querySelector(".palette-list")?.textContent).toContain("Switch to light theme");
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 3]);
    document.querySelector("dialog")!.close();
    const link = document.querySelector<HTMLButtonElement>('[data-view="home"]')!;
    link.focus();
    document.dispatchEvent(new Event("harness:refresh"));
    await vi.waitFor(() => expect(requests).toBe(2));
    expect(document.activeElement).toBe(link);
    expect(ui.data?.tasks[0]?.id).toBe(task.id);
    navigate("project", "a");
    last.resolve(Response.json(page));
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    navigate("project", "b");
    await vi.waitFor(() => expect(requests).toBe(4));
    imported.resolve({ render: mount });
    await imported.promise;
    expect(mount).not.toHaveBeenCalled();
    next.resolve(Response.json(page));
    await vi.waitFor(() => expect(mount).toHaveBeenCalledTimes(1));
    navigate("project", "a");
    await vi.waitFor(() => expect(document.querySelector("#routeStatus button")?.textContent).toBe("Retry"));
    document.querySelector<HTMLButtonElement>("#routeStatus button")!.click();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(4));
    unavailable = true;
    document.dispatchEvent(new Event("harness:refresh"));
    await vi.waitFor(() => expect(document.querySelector("#routeStatus button")?.textContent).toBe("Retry"));
    interrupted.resolve({ render: mount });
    await interrupted.promise;
    expect(mount).toHaveBeenCalledTimes(1);
  } finally {
    load.mockRestore();
    vi.unstubAllGlobals();
  }
});
