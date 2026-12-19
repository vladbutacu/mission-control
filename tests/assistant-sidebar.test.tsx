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
