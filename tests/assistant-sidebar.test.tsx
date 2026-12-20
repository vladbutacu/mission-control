// @vitest-environment happy-dom
/* global document, window, HTMLButtonElement, Window */
import { h, render } from "preact";
import { expect, it, vi } from "vitest";
import { RecentChats } from "../src/ui/features/assistant/viewer/recent-chats.tsx";
import { ChatList } from "../src/ui/features/assistant/viewer/chat-list.tsx";
import { sidebarCommand } from "../src/ui/features/assistant/viewer/sidebar.ts";

const dashboard = "http://127.0.0.1:4827";
const rows = ["train","lighting","review","other"].map((preview,i) => ({
  id: crypto.randomUUID(), title: i < 2 ? "hey" : preview, preview, revision: 1, draftRevision: 0
}));

it("shows only titles for repeated names and opens each chat by identity", () => {
  const root = document.createElement("div");
  const open = vi.fn();
  render(h(RecentChats, { rows, selected: rows[3]!.id, open }), root);
  expect(root.innerHTML).not.toMatch(/train|lighting/);
  const matches = root.querySelectorAll<HTMLButtonElement>('button[title="hey"]');
  expect(matches).toHaveLength(2);
  matches.forEach((button, index) => {
    expect(button.textContent).toBe("hey");
    button.click();
    expect(open).toHaveBeenLastCalledWith(rows[index]!.id);
  });
  expect(root.textContent).not.toContain("review");
  root.querySelector<HTMLButtonElement>('[aria-current="page"]')!.click();
  expect(open).toHaveBeenCalledWith(rows[3]!.id);
  root.querySelector<HTMLButtonElement>("[aria-expanded]")!.click();
  render(null,root);
});

it("accepts only navigation from the paired dashboard window", () => {
  const data = { type: "sam-navigate", action: rows[1]!.id };
  const msg = (origin: string, action: string, source: Window | null = window) =>
    new MessageEvent("message", { origin, source, data: { ...data, action } });
  expect(sidebarCommand(msg(dashboard,data.action),dashboard)).toBe(data.action);
  for (const page of ["inbox", "schedule", "blank"]) expect(sidebarCommand(msg(dashboard,page),dashboard)).toBe(page);
  expect(sidebarCommand(msg(dashboard,"delete"),dashboard)).toBeNull();
  expect(sidebarCommand(msg(dashboard,"new",null),dashboard)).toBeNull();
  expect(sidebarCommand(msg("http://127.0.0.1:9000","new"),dashboard)).toBeNull();
});

it("expands recent chats inline and requests a review for the chosen row", async () => {
  const root = document.createElement("div");
  const open = vi.fn();
  render(h(RecentChats, { rows, selected: "", open }), root);
  const click = async (label: string) => {
    const button = Array.from(root.querySelectorAll("button")).find(b => (b.getAttribute("aria-label") ?? b.textContent) === label);
    expect(button).toBeDefined();
    button!.click();
    await Promise.resolve();
  };
  expect(root.textContent).not.toContain("All chats");
  await click("Show more");
  await click("Delete other");
  expect(open).toHaveBeenCalledWith("review-delete:" + rows[3]!.id);
  await click("Show less");
  expect(root.textContent).not.toContain("other");
  render(null, root);
});

it("shows each reply status beside its chat in recent chats and history", async () => {
  const root = document.createElement("div");
  const conversations = (["queued", "thinking", "failed", "completed"] as const)
    .map((status, i) => ({ ...rows[i]!, status, hasDraft: i < 2 }));
  function check(selector: string) {
    const buttons = root.querySelectorAll(selector);
    expect(buttons[0]?.textContent).toContain("Queued");
    expect(buttons[1]?.textContent).toContain("Thinking");
    expect(buttons[2]?.textContent).toContain("Failed");
    expect(buttons[3]?.querySelector('[aria-label="Reply ready"][title="Reply ready"]')).toBeTruthy();
    expect(root.textContent).not.toContain("Draft");
  }
  render(h(RecentChats, { rows: conversations, selected: rows[3]!.id, open: vi.fn() }), root);
  root.querySelector<HTMLButtonElement>(".more-chats")!.click();
  await Promise.resolve();
  check(".recent-row > button:first-child");
  expect(root.innerHTML).not.toMatch(/train|lighting/);
  render(h(ChatList, {
    chat: { turns: [], conversations }, saved: true, standalone: false, active: false, history: true,
    navigate: vi.fn(), remove: vi.fn(), clearChat: vi.fn(), run: vi.fn(), flush: vi.fn()
  }), root);
  check(".chat-choice > button:first-child");
  render(null, root);
});

it("registers digests only for the paired chat and recent frames", async () => {
  const viewer = "http://[::1]:4911";
  const ui = { simulationEnabled: false, assistantEnabled: true, viewerOrigin: viewer, view: "assistant" };
  vi.doMock("@ui/app/state.js", () => ({ ui }));
  vi.doMock("@ui/app/router.js", () => ({ navigate: vi.fn() }));
  const { syncSamRail } = await import("../src/ui/shell/sam-rail.ts");
  const fetch = vi.fn().mockResolvedValueOnce({ status: 204 }).mockResolvedValueOnce({ status: 401 });
  vi.stubGlobal("fetch", fetch);
  const rail = document.createElement("div");
  rail.append(document.createElement("div"));
  const chat = document.createElement("iframe");
  vi.spyOn(document, "querySelector").mockImplementation(selector =>
    selector === "#viewContent iframe.sam-frame" ? chat : null);
  const digest = "a".repeat(64);
  function send(source: Window, origin = viewer, value = digest) {
    const port = { postMessage: vi.fn(), close: vi.fn() };
    window.dispatchEvent(new MessageEvent("message", {
      source, origin, data: { type: "sam-access", digest: value }, ports: [port as unknown as MessagePort]
    }));
    return port;
  }
  try {
    window.history.replaceState(null, "", "?simulation=1");
    syncSamRail(rail);
    expect(rail.querySelector("iframe")).toBeTruthy();
    const main = {} as Window;
    const recent = {} as Window;
    Object.defineProperty(chat, "contentWindow", { value: main });
    Object.defineProperty(rail.querySelector("iframe"), "contentWindow", { value: recent });
    send(window);
    send(main, "http://[::1]:4912");
    send(main, viewer, "invalid");
    expect(fetch).not.toHaveBeenCalled();
    const accepted = send(main);
    const rejected = send(recent);
    await vi.waitFor(() => expect(accepted.postMessage).toHaveBeenCalledWith(true));
    expect(rejected.postMessage).toHaveBeenCalledWith(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith("/api/assistant/access", expect.objectContaining({
      method: "POST", body: digest, headers: { "Content-Type": "text/plain", "X-Sam-Viewer-Origin": viewer }
    }));
  } finally {
    window.history.replaceState(null, "", "/");
    ui.assistantEnabled = false;
    syncSamRail(rail);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.doUnmock("@ui/app/state.js");
    vi.doUnmock("@ui/app/router.js");
  }
});
