// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { assistantChanged, watchAssistant } from "../src/ui/app/assistant-capability.ts";
import { readShell } from "../src/ui/data/route-state.ts";
import { ui } from "../src/ui/app/state.ts";

vi.mock("../src/ui/data/route-state.ts", () => ({ readShell: vi.fn() }));

it("refreshes only assistant capability once per local or remote change without broadcasting private fields", async () => {
  const post = vi.fn();
  let incoming!: (value: string) => void;
  vi.stubGlobal("BroadcastChannel", class {
    postMessage = post;
    set onmessage(fn: (event: { data: string }) => void) { incoming = value => fn({ data: value }); }
  });
  const shell = { projects: [], theme: "light" as const, simulationEnabled: false, assistantEnabled: true, viewerOrigin: "http://[::1]:40001" };
  const rendered = vi.fn();
  const failed = vi.fn();
  const previous = { ...ui };
  try {
    ui.view = "settings";
    ui.theme = "dark";
    vi.mocked(readShell).mockResolvedValueOnce(shell).mockResolvedValueOnce({ ...shell, viewerOrigin: "http://[::1]:40002" });
    watchAssistant(rendered, failed);
    assistantChanged();
    await vi.waitFor(() => expect(rendered).toHaveBeenCalledTimes(1));
    expect(post.mock.calls).toEqual([["refresh"]]);
    expect(ui.viewerOrigin).toBe(shell.viewerOrigin);
    incoming("refresh");
    await vi.waitFor(() => expect(rendered).toHaveBeenCalledTimes(2));
    expect(readShell).toHaveBeenCalledTimes(2);
    expect(ui.viewerOrigin).toBe("http://[::1]:40002");
    expect(ui.assistantEnabled).toBe(true);
    expect(ui.view).toBe("settings");
    expect(ui.theme).toBe("dark");
    expect(post).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
  } finally {
    Object.assign(ui, previous);
    vi.unstubAllGlobals();
  }
});
