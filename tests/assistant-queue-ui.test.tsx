// @vitest-environment happy-dom
/* global document, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.js";
import type { Chat } from "../src/ui/features/assistant/viewer/private-chat.js";

it("rejoins a queued chat without a duplicate send or replacing a newer draft", async () => {
  const root = document.createElement("main");
  const send = vi.fn();
  const change = vi.fn().mockResolvedValue(undefined);
  const show = (chat: Chat) => act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat, send, change, clearChat: vi.fn(),
  }), root));
  const pending = { id: "a", revision: 1, draftRevision: 1, draft: "Question", turns: [] };
  const entry = { text: "Question", sentAt: 123 };
  const input = () => root.querySelector<HTMLInputElement>("[aria-label='Message Sam']")!;
  try {
    await show({ ...pending, progress: { status: "queued", ...entry } });
    expect(root.querySelector(".question")?.textContent).toBe("Question");
    expect(root.querySelector(".queued[role=status]")?.textContent).toContain("Queued");
    expect(input().value).toBe("");
    await act(async () => {
      input().value = "Next draft";
      input().dispatchEvent(new Event("input"));
      root.querySelector(".composer form")!.dispatchEvent(new Event("submit"));
    });
    expect(send).not.toHaveBeenCalled();
    await show({ ...pending, progress: { status: "thinking", ...entry } });
    expect(root.querySelector(".thinking")?.textContent).toBe("Thinking…");
    await show({ ...pending, draftRevision: 2, revision: 2, draft: "", progress: { status: "completed" },
      turns: [{ text: "Question", answer: "Answer" }] });
    expect(root.querySelector(".thinking")).toBeNull();
    expect(root.querySelectorAll(".question")).toHaveLength(1);
    expect(input().value).toBe("Next draft");
  } finally { act(() => render(null, root)); }
});

it("restores a queued edit on reload, then shows the original history with an edit-specific retry on failure", async () => {
  const root = document.createElement("main");
  const send = vi.fn().mockResolvedValue(undefined);
  const change = vi.fn().mockResolvedValue(undefined);
  const show = (status: "queued" | "failed") => act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat: { id: "a", revision: 4, draftRevision: 3, draft: "Next draft",
      progress: { status, text: "Replacement", edit: "b", sentAt: 123 },
      turns: [{ id: "a", text: "First", answer: "Keep" }, { id: "b", text: "Old", answer: "Original" },
        { id: "c", text: "Third", answer: "Later reply" }] },
    send, change, clearChat: vi.fn(),
  }), root));
  try {
    await show("queued");
    expect(root.textContent).toContain("Keep");
    expect(root.textContent).not.toContain("Original");
    expect(root.textContent).not.toContain("Later reply");
    expect(root.textContent).toContain("Replacement");
    expect(root.querySelector(".queued[role=status]")?.textContent).toContain("Queued");
    await show("failed");
    expect(root.textContent).toContain("Original");
    expect(root.textContent).toContain("Later reply");
    expect(root.querySelector<HTMLInputElement>("[aria-label='Message Sam']")!.value).toBe("Next draft");
    await act(async () => Array.from(root.querySelectorAll("button")).find(b => b.textContent === "Retry edit")!.click());
    expect(send).toHaveBeenCalledWith({ text: "Replacement" }, { id: "a", revision: 4, draftRevision: 3, edit: "b" });
    expect(root.textContent).not.toContain("Later reply");
  } finally { act(() => render(null, root)); }
});

it("keeps a second draft with the exact text of the question awaiting a reply", async () => {
  const root = document.createElement("main");
  const change = vi.fn().mockResolvedValue(undefined);
  const send = vi.fn().mockResolvedValue(undefined);
  const show = (chat: Chat) => act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat, send, change, clearChat: vi.fn(),
  }), root));
  const pending = { id: "a", revision: 1, draftRevision: 1, turns: [] };
  const field = () => root.querySelector<HTMLInputElement>("[aria-label='Message Sam']")!;
  try {
    await show({ ...pending, draft: "Yes" });
    await act(async () => { root.querySelector(".composer form")!.dispatchEvent(new Event("submit")); });
    await show({ ...pending, draft: "", progress: { status: "thinking", text: "Yes", sentAt: 123 } });
    expect(field().value).toBe("");
    await act(async () => { field().value = "Yes"; field().dispatchEvent(new Event("input")); });
    expect(field().value).toBe("Yes");
    await show({ ...pending, draft: "", draftRevision: 2, revision: 2,
      progress: { status: "completed" }, turns: [{ text: "Yes", answer: "Okay" }] });
    expect(field().value).toBe("Yes");
    await vi.waitFor(() => expect(change).toHaveBeenCalledWith(expect.objectContaining({ draft: "Yes", revision: 2 })));
  } finally { act(() => render(null, root)); }
});

it("saves typing between the first draft acknowledgement and queue admission", async () => {
  const root = document.createElement("main");
  const change = vi.fn().mockResolvedValue(undefined);
  const send = vi.fn().mockResolvedValue(undefined);
  const show = (draftRevision: number, draft: string, admitted = false) => act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat: { id: "a", revision: 1, draftRevision, draft, turns: [], ...(admitted && {
      progress: { status: "thinking" as const, text: "Yes", sentAt: 123, draftRevision: 1 } }) },
    send, change, clearChat: vi.fn(),
  }), root));
  const type = () => act(async () => {
    const field = root.querySelector<HTMLInputElement>("[aria-label='Message Sam']")!;
    field.value = "Yes";
    field.dispatchEvent(new Event("input"));
  });
  try {
    await show(0, "");
    await type();
    await act(async () => { root.querySelector(".composer form")!.dispatchEvent(new Event("submit")); });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await type();
    await show(1, "Yes");
    await show(1, "", true);
    await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ draftRevision: 1, draft: "Yes" })));
  } finally { act(() => render(null, root)); }
});
