// @vitest-environment happy-dom
/* global document, window */
import { h, render } from "preact";
import { expect, it, vi } from "vitest";
import { navigate } from "../src/ui/app/router.ts";
import { VIEW_REGISTRY } from "../src/ui/app/registry.ts";

vi.mock("@ui/data/events.js", () => ({ connectStateEvents: vi.fn(), onConnectionChange: vi.fn() }));
vi.mock("@ui/shell/update-pill.js", () => ({ startVersionPolling: vi.fn(), bindUpdatePill: vi.fn(), updatePillHtml: () => "" }));

it("navigates from Metrics to Settings without a global snapshot or loading replacement", async () => {
  document.body.innerHTML = '<nav id="appRail"></nav><main id="viewContent"></main>';
  window.location.hash = "#/metrics";
  const paths: string[] = [];
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  const metrics = vi.fn(() => { render(h("div", null, "Metrics report"), document.querySelector("#viewContent")!); });
  const settings = vi.fn(() => { render(h("div", null, "Assistant settings"), document.querySelector("#viewContent")!); });
  vi.spyOn(VIEW_REGISTRY, "metrics").mockResolvedValue({ render: metrics });
  vi.spyOn(VIEW_REGISTRY, "settings").mockResolvedValue({ render: settings });
  const project = vi.fn();
  vi.spyOn(VIEW_REGISTRY, "project").mockResolvedValue({ render: project });
  vi.stubGlobal("fetch", async (path: string) => {
    paths.push(path);
    if (path.includes("scope=memory")) await delayed;
    if (path === "/api/state/shell") return Response.json({ theme: "dark", projects: [] });
    return Response.json({ snapshot: "a", part: 0, next: null, data: { memoryPages: [], tasks: [], inflightTaskIds: [], interactiveSessions: [] } });
  });
  try {
    await import("../src/ui/app/bootstrap.ts");
    await vi.waitFor(() => expect(metrics).toHaveBeenCalled());
    expect(paths).not.toContain("/api/state");
    navigate("settings", null, { settingsSection: "assistant" });
    expect(document.querySelector("#viewContent")?.textContent).toBe("Metrics report");
    await vi.waitFor(() => expect(settings).toHaveBeenCalled());
    expect(paths.filter(path => path === "/api/state/shell")).toHaveLength(1);
    expect(paths.some(path => path.includes("scope=settings"))).toBe(false);
    await vi.waitFor(() => expect(paths.some(path => path.includes("scope=tasks"))).toBe(true));
    navigate("project", "sample", { projectTab: "memory" });
    await vi.waitFor(() => expect(document.querySelector("#viewContent [aria-busy=true]")).toBeTruthy());
    expect(document.querySelector("#viewContent")?.textContent).not.toContain("Assistant settings");
    finish();
    await vi.waitFor(() => expect(project).toHaveBeenCalled());
  } finally { finish(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

it("can use a completed query whose first view was superseded before mounting", async () => {
  const { destination } = await import("../src/ui/data/destination.ts");
  const { ui } = await import("../src/ui/app/state.ts");
  const { queries } = await import("../src/ui/data/queries.ts");
  const read = vi.fn(async () => Response.json({ root: "demo", settings: { theme: "light" } }));
  vi.stubGlobal("fetch", read);
  try {
    const route = { ...ui, view: "settings" as const, settingsSection: "appearance" as const };
    const signal = new AbortController().signal;
    await destination(route, signal).update;
    const retry = await destination(route, signal).update;
    expect(retry?.(ui.data!).root).toBe("demo");
    expect(await destination(route, signal).update).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  } finally { queries.clear(); vi.unstubAllGlobals(); }
});
