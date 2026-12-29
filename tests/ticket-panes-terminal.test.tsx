// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { TerminalPane } from "../src/ui/shared/components/terminal-pane.tsx";
import { api } from "../src/ui/data/api.ts";

vi.mock("@ui/data/api.js", () => ({ api: vi.fn() }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} proposeDimensions() {} } }));
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  loadAddon() {} open() {} dispose() {} onData() {} focus() {} write() {}
} }));

it("closes input before fetching a replacement and retries only a disconnected active session", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const style = document.createElement("style");
  style.id = "xterm-stylesheet";
  document.head.append(style);
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onclose?: () => void;
    close = vi.fn(() => { this.readyState = 3; this.onclose?.(); });
    constructor() { sockets.push(this); }
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.mocked(api).mockResolvedValue({ id: "a", alive: true });
  try {
    await act(async () => render(h(TerminalPane, { sessionId: "a", active: true }), host));
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.close();
    await vi.waitFor(() => expect(sockets.length).toBe(2), { timeout: 3500 });
    vi.mocked(api).mockReturnValueOnce(new Promise(() => {}));
    await act(async () => render(h(TerminalPane, { sessionId: "b", active: true }), host));
    expect(sockets[1]!.close).toHaveBeenCalledOnce();
  } finally {
    act(() => render(null, host));
    style.remove();
    host.remove();
    vi.unstubAllGlobals();
  }
});
