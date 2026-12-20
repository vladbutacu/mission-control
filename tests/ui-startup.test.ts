// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://127.0.0.1:8123/"}
/* global document, window */
import { expect, it, vi } from "vitest";
import { ui } from "../src/ui/app/state.ts";

vi.mock("@ui/data/events.js", () => ({ connectStateEvents: vi.fn(), onConnectionChange: vi.fn() }));
vi.mock("@ui/shell/update-pill.js", () => ({ startVersionPolling: vi.fn(), bindUpdatePill: vi.fn(), updatePillHtml: () => "" }));

it("reserves Assistant through failure, recovers in place and ignores an obsolete page response", async () => {
  document.body.innerHTML = '<nav id="appRail"></nav><main id="viewContent"></main>';
  window.location.hash = "#/assistant";
  const shell = { theme: "light", projects: [{ id: "sample", name: "Sample", status: "active", repoPath: "/sample" }] };
  let attempts = 0;
  let finish!: (value: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const fetcher = vi.fn(async (path: string) => {
    if (path === "/api/state/shell") {
      attempts++;
      if (attempts === 1) return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      if (attempts === 2) return new Response(null, { status: 503 });
      return Response.json(shell);
    }
    if (path === "/api/assistant/settings") return delayed;
    if (path.endsWith("quickstarts")) return Response.json({ items: [] });
    if (path.endsWith("intake/session")) return Response.json({ queue: [] });
    return Response.json({ snapshot: "a", part: 0, next: null, data: { tasks: [], inflightTaskIds: [], interactiveSessions: [] } });
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    await import("../src/ui/app/bootstrap.ts");
    const page = document.querySelector("#viewContent")!;
    expect(ui.view).toBe("assistant");
    await vi.waitFor(() => expect(page.textContent).toContain("startup link"));
    page.querySelector("button")!.click();
    await vi.waitFor(() => expect(page.textContent).toContain("Couldn’t load"));
    await vi.waitFor(() => expect(page.querySelector("button")?.textContent).toBe("Retry"));
    page.querySelector("button")!.click();
    await vi.waitFor(() => expect(page.querySelector("button")?.textContent).toBe("Set up Assistant"));
    expect(ui.theme).toBe("light");
    expect(ui.assistantEnabled).toBe(false);
    page.querySelector("button")!.click();
    await vi.waitFor(() => expect(fetcher.mock.calls.some(([path]) => path === "/api/assistant/settings")).toBe(true));
    expect(ui.settingsSection).toBe("assistant");
    document.dispatchEvent(new Event("harness:new-task"));
    await vi.waitFor(() => expect(page.querySelector("textarea")).toBeTruthy());
    const draft = page.querySelector("textarea")!;
    expect(document.activeElement).toBe(draft);
    draft.value = "Keep this draft";
    draft.dispatchEvent(new Event("input", { bubbles: true }));
    draft.setSelectionRange(2, 6);
    finish(Response.json({ snapshot: "old", part: 0, next: null, data: {} }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(draft);
    expect(draft.value).toBe("Keep this draft");
    expect([draft.selectionStart, draft.selectionEnd]).toEqual([2, 6]);
    expect(fetcher.mock.calls.map(([path]) => path)).not.toContain("/api/state");
    expect(fetcher.mock.calls.map(([path]) => path)).not.toContain("/api/agent-config/probe");
  } finally {
    vi.unstubAllGlobals();
  }
});
