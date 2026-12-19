// @vitest-environment happy-dom
/* global document, HTMLTextAreaElement, HTMLInputElement, HTMLDialogElement, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.js";

it("keeps a failed revision separate from the composer and selects a sibling by ID", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  const send = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue(undefined);
  const change = vi.fn().mockResolvedValue(undefined);
  const click = (name: string) => act(async () => {
    Array.from(root.querySelectorAll("button")).find(b => (b.getAttribute("aria-label") ?? b.textContent) === name)!.click();
  });
  const show = (revised = false) => act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat: { id: "a", revision: revised ? 4 : 3, draft: "Tomorrow", draftRevision: 2,
      turns: [revised ? { id: "c", text: "Where?", answer: "At home", versions: ["a", "b", "c"] }
        : { id: "b", text: "When?", answer: "Friday", versions: ["a", "b"] }] },
    send, change, clearChat: vi.fn(),
  }), root));
  try {
    await show();
    await click("Edit message");
    const field = () => root.querySelector<HTMLTextAreaElement>("dialog[open] textarea")!;
    expect(document.activeElement).toBe(field());
    expect(field().value).toBe("When?");
    await click("Cancel");
    expect(send).not.toHaveBeenCalled();
    await click("Edit message");
    await act(async () => {
      field().value = "Where?";
      field().dispatchEvent(new Event("input"));
    });
    await click("Send edit");
    await vi.waitFor(() => expect(root.textContent).toContain("Sam couldn’t reply"));
    expect(field().value).toBe("Where?");
    expect(root.textContent).toContain("Friday");
    expect(root.querySelector<HTMLInputElement>("[aria-label='Message Sam']")!.value).toBe("Tomorrow");
    await click("Send edit");
    expect(send).toHaveBeenLastCalledWith({ text: "Where?" }, { id: "a", revision: 3, draftRevision: 2, edit: "b" });
    await vi.waitFor(() => expect(field()).toBeNull());
    expect(root.querySelector(".question")?.textContent).toBe("Where?");
    expect(root.querySelector(".thinking")).toBeTruthy();
    await show(true);
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>("[aria-label='Previous version']")?.disabled).toBe(false));
    await click("Previous version");
    await vi.waitFor(() => expect(change).toHaveBeenCalledWith({ action: "version", target: "b", id: "a", revision: 4 }));
  } finally { act(() => render(null, root)); root.remove(); }
});

it("excludes cutoff turns and keeps stale revisions available for copying only", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  const send = vi.fn();
  const show = (revision: number) => act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat: { id: "a", revision, turns: [
      { id: "old", text: "Old", answer: "Before", editable: false },
      { id: "new", text: "New", answer: "After" },
    ] },
    send, change: vi.fn(), clearChat: vi.fn(),
  }), root));
  try {
    await show(1);
    const buttons = root.querySelectorAll<HTMLButtonElement>("[aria-label='Edit message']");
    expect(buttons).toHaveLength(1);
    await act(async () => buttons[0]!.click());
    await show(2);
    const field = root.querySelector<HTMLTextAreaElement>("dialog[open] textarea")!;
    expect(field.value).toBe("New");
    expect(field.readOnly).toBe(true);
    expect(root.querySelector("dialog[open] button[type=submit]")).toBeNull();
    expect(send).not.toHaveBeenCalled();
  } finally { act(() => render(null, root)); root.remove(); }
});

it("retains a pending edit through a native close and a failed reply", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  let fail!: (reason: Error) => void;
  const send = vi.fn(() => new Promise<never>((_, reject) => { fail = reject; }));
  try {
    await act(async () => render(h(PersonalReader, {
      profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [] },
      chat: { id: "a", revision: 3, turns: [{ id: "b", text: "Friday", answer: "Original" },
        { id: "c", text: "Later question", answer: "Later reply" }] },
      send, change: vi.fn(), clearChat: vi.fn(),
    }), root));
    await act(async () => root.querySelector<HTMLButtonElement>("[aria-label='Edit message']")!.click());
    const dialog = root.querySelector<HTMLDialogElement>(".message-edit dialog")!;
    const editor = dialog.querySelector("textarea")!;
    await act(async () => {
      editor.value = "Saturday";
      editor.dispatchEvent(new Event("input"));
    });
    await act(async () => dialog.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(dialog.open).toBe(false);
    expect(root.querySelector(".question")?.textContent).toBe("Saturday");
    expect(root.querySelector(".thinking")?.textContent).toBe("Thinking…");
    expect(root.textContent).not.toContain("Original");
    expect(root.textContent).not.toContain("Later question");
    expect(root.textContent).not.toContain("Later reply");
    await act(async () => dialog.close());
    await act(async () => fail(Error("offline")));
    await vi.waitFor(() => expect(dialog.open).toBe(true));
    expect(dialog.querySelector("textarea")?.value).toBe("Saturday");
    expect(dialog.querySelector("[role=alert]")).toBeTruthy();
    expect(root.textContent).toContain("Original");
    expect(root.textContent).toContain("Later reply");
  } finally { act(() => render(null, root)); root.remove(); }
});

it.each(["before", "after"] as const)("returns focus when the new revision arrives %s the request resolves", async order => {
  const root = document.createElement("main");
  document.body.append(root);
  let done!: () => void;
  const request = vi.fn(() => new Promise<void>(resolve => { done = resolve; }));
  const show = (revision: number) => act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat: { id: "a", revision, turns: [{ id: revision % 2 ? "a" : "b", text: "Question", answer: "Answer",
      ...(revision > 1 && { versions: ["a", "b"] }) }] },
    send: request, change: request, clearChat: vi.fn(),
  }), root));
  const edit = () => root.querySelector<HTMLButtonElement>("[aria-label='Edit message']")!;
  const finish = async (revision: number) => {
    if (order === "before") await show(revision);
    await act(async () => done());
    if (order === "after") await show(revision);
  };
  try {
    await show(1);
    edit().focus();
    await act(async () => edit().click());
    await act(async () => root.querySelector<HTMLButtonElement>(".message-edit button[type=submit]")!.click());
    await finish(2);
    await vi.waitFor(() => expect(document.activeElement === edit()).toBe(true));
    const previous = root.querySelector<HTMLButtonElement>("[aria-label='Previous version']")!;
    previous.focus();
    await act(async () => previous.click());
    await finish(3);
    await vi.waitFor(() => expect(document.activeElement === edit()).toBe(true));
    await act(async () => root.querySelector<HTMLButtonElement>("[aria-label='Next version']")!.click());
    const input = root.querySelector<HTMLInputElement>("[aria-label='Message Sam']")!;
    input.focus();
    await finish(4);
    expect(document.activeElement === input).toBe(true);
  } finally { act(() => render(null, root)); root.remove(); }
});
