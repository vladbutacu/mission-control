// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.tsx";
import type { ReaderSnapshot } from "../src/ui/features/assistant/viewer/session.ts";

const root = document.createElement("div");
const clearChat = vi.fn(async () => ({ review: "ticket" }));
const turns = [{ text: "Next?", answer: "Check Inbox." }];
function show(revision?: number, history = turns) {
  document.body.append(root);
  const snapshot: ReaderSnapshot = {
    health: { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" },
    items: [], conversation: true, sampleChat: { revision, turns: history },
  };
  return act(async () => { render(h(Reader, { snapshot, clearChat }), root); });
}
const button = (label: string) => Array.from(root.querySelectorAll("button")).find(b => b.textContent === label);
const click = (label: string) => act(async () => { button(label)!.click(); });
afterEach(() => {
  render(null, root);
  root.remove();
  clearChat.mockClear();
});

it("requires a preview and separate confirmation for saved turns", async () => {
  await show();
  expect(button("Clear chat")).toBeUndefined();
  await show(1, []);
  expect(button("Clear chat")).toBeUndefined();
  await show(2);
  expect(button("Clear chat")).toBeDefined();
  await click("Clear chat");
  expect(clearChat.mock.calls).toEqual([[{ op: "preview", revision: 2 }]]);
  expect(root.querySelector("dialog[open]")?.textContent).toContain("permanently");
  expect(root.querySelector(".source-manager dialog[open] .source-actions .apply.danger")).toBe(button("Delete conversation"));
  await click("Delete conversation");
  expect(clearChat).toHaveBeenLastCalledWith({ op: "confirm", review: "ticket" });
});

it("focuses Cancel and dismisses a native keyboard cancellation without deleting", async () => {
  await show(2);
  button("Clear chat")!.focus();
  await click("Clear chat");
  expect(document.activeElement).toBe(button("Cancel"));
  await act(async () => { root.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(clearChat).toHaveBeenLastCalledWith({ op: "cancel", review: "ticket" });
  expect(root.querySelector("dialog[open]")).toBeNull();
  expect(document.activeElement).toBe(button("Clear chat"));
});

it("drops a stale review when another window changes the chat", async () => {
  await show(2);
  await click("Clear chat");
  await show(3);
  expect(root.querySelector("dialog[open]")).toBeNull();
  expect(button("Delete conversation")).toBeUndefined();
  await click("Clear chat");
  expect(clearChat).toHaveBeenLastCalledWith({ op: "preview", revision: 3 });
  await click("Cancel");
  expect(clearChat).toHaveBeenLastCalledWith({ op: "cancel", review: "ticket" });
});

it("announces pending review and allows retry after failure", async () => {
  let fail!: () => void;
  clearChat.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  await show(2);
  await click("Clear chat");
  expect(Array.from(root.querySelectorAll('[role="status"]'), node => node.textContent)).toContain("Updating…");
  await act(async () => fail());
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Try again");
  await click("Clear chat");
  expect(root.querySelector("dialog[open]")).toBeTruthy();
});

it("can read or clear earlier messages after a memory change", async () => {
  document.body.append(root);
  const snapshot: ReaderSnapshot = {
    health: { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" },
    items: [], conversation: true, sampleChat: { revision: 3, turns: [], earlier: turns },
  };
  await act(async () => { render(h(Reader, { snapshot, clearChat }), root); });
  expect(root.textContent).not.toContain("Check Inbox.");
  expect(button("Earlier messages")).toBeDefined();
  await click("Earlier messages");
  expect(root.textContent).toContain("Check Inbox.");
  expect(button("Clear chat")).toBeDefined();
  await click("Clear chat");
  expect(clearChat).toHaveBeenLastCalledWith({ op: "preview", revision: 3 });
});
