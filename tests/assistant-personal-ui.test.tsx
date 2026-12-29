// @vitest-environment happy-dom
/* global document, window, HTMLElement, HTMLInputElement, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.tsx";

it("opens Today without exposing the selected draft and filters history locally", async () => {
  const root = document.createElement("div");
  const change = vi.fn().mockResolvedValue(undefined);
  const row = { id: "a", title: "Appointments", revision: 3, draftRevision: 2 };
  try {
    await act(async () => render(h(PersonalReader, {
      initialPage: "today",
      profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [] },
      chat: { ...row, draft: "Tomorrow", turns: [], conversations: [row, { ...row, id: "b", title: "Travel" }] },
      send: vi.fn(), clearChat: vi.fn(), change,
    }), root));
    expect(root.textContent).toContain("Today");
    expect(root.textContent).toContain("Nothing scheduled");
    expect(root.textContent).toContain("No open items");
    expect(root.querySelector(".google-sources")).toBeNull();
    expect(root.querySelector<HTMLInputElement>(".composer input")?.value).toBe("");
    await act(async () => { root.querySelector<HTMLButtonElement>('[aria-label="All chats"]')!.click(); });
    const search = root.querySelector<HTMLInputElement>('input[type=search]')!;
    await act(async () => { search.value = "travel"; search.dispatchEvent(new Event("input")); });
    expect(root.querySelectorAll(".chat-choice")).toHaveLength(1);
    expect(root.querySelector(".chat-choice")?.textContent).toContain("Travel");
    expect(change).not.toHaveBeenCalled();
    await act(async () => { root.querySelector<HTMLButtonElement>(".chat-choice button")!.click(); });
    expect(change).toHaveBeenCalledWith({ id: "a", revision: 3, action: "select", target: "b" });
  } finally { act(() => render(null, root)); }
});

it("restores a private draft and saves edits before opening another conversation", async () => {
  const root = document.createElement("div");
  const change = vi.fn().mockResolvedValue(null);
  const sentAt = Date.UTC(2026, 11, 6);
  try {
    await act(async () => render(h(PersonalReader, {
      profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [] },
      chat: { id: "a", revision: 3, title: "Appointments", draft: "Tomorrow", draftRevision: 2, position: -1,
        turns: [{ text: "When?", answer: "Friday", sentAt, answeredAt: sentAt + 86400000 }], conversations: [] },
      send: vi.fn(), clearChat: vi.fn(), change,
    }), root));
    const input = root.querySelector("input[aria-label='Message Sam']") as HTMLInputElement;
    expect(root.querySelector(".chat-list b")?.textContent).toBe("Appointments");
    expect(input.value).toBe("Tomorrow");
    expect(root.querySelectorAll(".exchange time")).toHaveLength(2);
    expect(root.querySelectorAll(".chat-day")).toHaveLength(2);
    await act(async () => {
      input.value = "Monday";
      input.dispatchEvent(new Event("input"));
    });
    await act(async () => { Array.from(root.querySelectorAll("button")).find(b => b.textContent === "New chat")!.click(); });
    await vi.waitFor(() => expect(change.mock.calls).toEqual([
      [{ action: "draft", id: "a", revision: 3, draftRevision: 2, position: -1, draft: "Monday" }],
      [{ action: "new", id: "a", revision: 3 }],
    ]));
  } finally { act(() => render(null, root)); }
});

function chatWindow(root: HTMLElement, send: ReturnType<typeof vi.fn>, change: ReturnType<typeof vi.fn>) {
  const display = (id: string, draft: string, draftRevision: number, answered = false) => act(async () => render(h(PersonalReader, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat: { id, revision: answered ? 4 : 3, title: id, draft, draftRevision, position: -1,
      turns: answered ? [{ text: "When?", answer: "Friday" }] : [], conversations: [] },
    send, clearChat: vi.fn(), change,
  }), root));
  const field = () => root.querySelector("input[aria-label='Message Sam']") as HTMLInputElement;
  return { display, field };
}

it("keeps the conversation title separate from navigation during the first send", async () => {
  const root = document.createElement("div");
  const { display, field } = chatWindow(root, vi.fn().mockResolvedValue(undefined), vi.fn().mockResolvedValue(undefined));
  const buttons = () => Array.from(root.querySelectorAll(".chat-list > button"), button =>
    button.querySelector("b")?.textContent ?? button.textContent);
  try {
    await display("New chat", "", 0);
    expect(buttons()).toEqual([]);
    await act(async () => {
      field().value = "When?";
      field().dispatchEvent(new Event("input"));
    });
    expect(buttons()).toEqual(["New chat"]);
    await act(async () => { root.querySelector(".composer form")!.dispatchEvent(new Event("submit")); });
    expect(field().value).toBe("");
    expect(buttons()).toEqual(["New chat"]);
    await display("New chat", "", 1, true);
    expect(buttons()).toEqual(["New chat"]);
  } finally { render(null, root); }
});

it("keeps a pending message and a subsequent draft tied to their chat when the reply arrives", async () => {
  const root = document.createElement("div");
  const change = vi.fn().mockResolvedValue(undefined);
  const send = vi.fn().mockResolvedValue(undefined);
  const { display, field } = chatWindow(root, send, change);
  try {
    await display("a", "When?", 2);
    await act(async () => { root.querySelector(".composer form")!.dispatchEvent(new Event("submit")); });
    expect(send).toHaveBeenCalledWith({ text: "When?" }, { id: "a", revision: 3, draftRevision: 2 });
    expect(root.querySelector(".thinking")).toBeTruthy();
    await act(async () => {
      field().value = "Next";
      field().dispatchEvent(new Event("input"));
    });
    await display("a", "", 3, true);
    expect(field().value).toBe("Next");
    await vi.waitFor(() => expect(change).toHaveBeenCalledWith({
      action: "draft", id: "a", revision: 4, draftRevision: 3, draft: "Next", position: -1,
    }));
    await display("b", "Project", 0);
    expect(root.querySelector(".thinking")).toBeNull();
    expect(field().value).toBe("Project");
  } finally { act(() => render(null, root)); }
});

it("keeps a failed message with its source and preserves a newer draft on retry", async () => {
  const root = document.createElement("div");
  const change = vi.fn().mockResolvedValue(undefined);
  let reject!: () => void;
  const send = vi.fn().mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; })).mockResolvedValue(undefined);
  const { display, field } = chatWindow(root, send, change);
  try {
    await display("a", "When?", 2);
    await act(async () => { root.querySelector(".composer form")!.dispatchEvent(new Event("submit")); });
    await display("b", "Project", 0);
    await act(async () => reject());
    expect(root.querySelector(".composer [role=alert]")).toBeNull();
    expect(field().value).toBe("Project");
    await display("a", "Next", 3);
    await act(async () => { root.querySelector<HTMLButtonElement>(".retry")!.click(); });
    await display("a", "", 4, true);
    expect(field().value).toBe("Next");
  } finally { act(() => render(null, root)); }
});

it("releases a completed send when another window has already rewound its chat", async () => {
  const root = document.createElement("div");
  let finish!: () => void;
  const send = vi.fn().mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  const { display, field } = chatWindow(root, send, vi.fn().mockResolvedValue(undefined));
  try {
    await display("a", "Original question", 2);
    await act(async () => { root.querySelector(".composer form")!.dispatchEvent(new Event("submit")); });
    await display("b", "Unrelated draft", 0);
    await act(async () => finish());
    expect(field().value).toBe("Unrelated draft");
    await display("a", "New draft", 3, true);
    expect(root.querySelector(".thinking")).toBeNull();
    expect(field().value).toBe("New draft");
    await act(async () => { root.querySelector(".composer form")!.dispatchEvent(new Event("submit")); });
    expect(send).toHaveBeenLastCalledWith({ text: "New draft" }, { id: "a", revision: 4, draftRevision: 3 });
  } finally { act(() => render(null, root)); }
});

it("retries a failed save and requires an explicit choice before replacing another window’s draft", async () => {
  const root = document.createElement("div");
  const change = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue(undefined);
  const { display, field } = chatWindow(root, vi.fn(), change);
  const click = (label: string) => act(async () => {
    Array.from(root.querySelectorAll("button")).find(b => b.textContent === label)!.click();
  });
  try {
    await display("a", "", 0);
    const type = (value: string) => act(async () => {
      field().value = value;
      field().dispatchEvent(new Event("input"));
    });
    await type("Local");
    await vi.waitFor(() => expect(root.textContent).toContain("Retry save"));
    await click("Retry save");
    await vi.waitFor(() => expect(change).toHaveBeenCalledTimes(2));
    await type("Local edit");
    await display("a", "Remote", 2);
    expect(field().value).toBe("Local edit");
    expect(root.querySelector(".composer")?.textContent).toContain("Remote");
    await type("Keep mine");
    await click("New chat");
    expect(change).toHaveBeenCalledTimes(2);
    await click("Replace saved draft");
    await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith(expect.objectContaining({
      draft: "Keep mine", draftRevision: 2,
    })));
  } finally { act(() => render(null, root)); }
});

it("dispatches the latest edit at unload even with an unfinished save", async () => {
  const root = document.createElement("div");
  let saved!: () => void;
  const change = vi.fn().mockReturnValueOnce(new Promise<void>(resolve => { saved = resolve; })).mockResolvedValue(undefined);
  const { display, field } = chatWindow(root, vi.fn(), change);
  function type(value: string) {
    act(() => {
      field().value = value;
      field().dispatchEvent(new Event("input"));
    });
  }
  try {
    await display("a", "", 0);
    type("One");
    await vi.waitFor(() => expect(change).toHaveBeenCalledTimes(1));
    type("Two");
    window.dispatchEvent(new Event("beforeunload"));
    expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ draft: "Two", draftRevision: 0, pendingDraft: "One" }));
  } finally { await act(async () => saved()); act(() => render(null, root)); }
});

it("keeps typing and Enter on Today bound to the new chat while selection loads", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const change = vi.fn().mockResolvedValue(undefined);
  const send = vi.fn().mockResolvedValue(undefined);
  const row = { id: "a", title: "Appointments", revision: 3, draftRevision: 2 };
  const display = (fresh: boolean) => act(async () => render(h(PersonalReader, {
    initialPage: "today",
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [] },
    chat: { ...row, ...(fresh ? { id: "b", title: "New chat", draft: "" } : { draft: "Tomorrow" }),
      turns: [], conversations: [row] },
    send, clearChat: vi.fn(), change,
  }), root));
  try {
    await display(false);
    const input = root.querySelector<HTMLInputElement>(".composer input")!;
    for (const value of ["A", "A different question"]) await act(async () => {
      input.value = value;
      input.dispatchEvent(new Event("input"));
    });
    await act(async () => { root.querySelector(".composer form")!.dispatchEvent(new Event("submit")); });
    expect(change.mock.calls).toEqual([[{ id: "a", revision: 3, action: "new" }]]);
    expect(send).not.toHaveBeenCalled();
    await display(true);
    expect(root.querySelector(".chat-list")?.textContent ?? "").not.toContain("New chat");
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ text: "A different question" },
      { id: "b", revision: 3, draftRevision: 3 }));
    expect(document.activeElement).toBe(root.querySelector(".composer input"));
  } finally { act(() => render(null, root)); root.remove(); }
});

it("opens a linked discussion from Today and history and returns to the expanded Inbox item", async () => {
  const root = document.createElement("div");
  const change = vi.fn().mockResolvedValue(undefined);
  const general = { id: "a", title: "Work", revision: 3, draftRevision: 2 };
  const linked = { ...general, id: "b", title: "Travel", topic: "train" };
  const display = (discussion: boolean) => act(async () => render(h(PersonalReader, {
    initialPage: "today",
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [],
      inbox: [{ ref: "train", title: "Departure changed", detail: "Check the platform", at: 123456789,
        source: { provider: "Calendar", account: "team@example.invalid" } }] },
    chat: { ...(discussion ? linked : general), turns: discussion ? [{ text: "When?", answer: "At noon" }] : [],
      conversations: [linked, general] },
    send: vi.fn(), clearChat: vi.fn(), change,
  }), root));
  const click = (selector: string) => act(async () => { root.querySelector<HTMLButtonElement>(selector)!.click(); });
  try {
    await display(false);
    expect(root.querySelector(".personal-inbox article")?.textContent).toContain("Check the platform");
    await click(".personal-inbox h1 button");
    await click(".advice-row");
    await click(".personal-inbox .buttons button");
    expect(change).toHaveBeenCalledWith({ id: "a", revision: 3, action: "discuss", target: "train" });
    await display(true);
    expect(root.querySelector("[role=log]")?.textContent).toContain("At noon");
    await click(".discussion-header button");
    expect(root.querySelector(".advice-row")?.getAttribute("aria-expanded")).toBe("true");
    await click('[aria-label="All chats"]');
    await click(".chat-choice button");
    expect(root.querySelector(".discussion-header")?.textContent).toContain("Departure changed");
    expect(root.querySelector("[role=log]")?.textContent).toContain("At noon");
  } finally { act(() => render(null, root)); }
});

it("uses the empty conversation immediately so New chat cannot race its first send", async () => {
  const root = document.createElement("div");
  const change = vi.fn().mockResolvedValue(undefined);
  try {
    await act(async () => render(h(PersonalReader, {
      initialPage: "today",
      profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [] },
      chat: { id: "blank", revision: 0, draft: "", turns: [], conversations: [] },
      send: vi.fn(), clearChat: vi.fn(), change,
    }), root));
    await act(async () => root.querySelector<HTMLButtonElement>('[aria-label="New chat"]')!.click());
    expect(root.querySelector(".thread-scroll")).toBeTruthy();
    expect(change).not.toHaveBeenCalled();
  } finally { act(() => render(null, root)); }
});

it("counts Slack mentions on Today and opens their controls only inside Inbox", async () => {
  const root = document.createElement("div");
  try {
    await act(async () => render(h(PersonalReader, {
      initialPage: "today", slack: vi.fn().mockResolvedValue({ thread: [] }),
      profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [],
        slack: { revision: 1, connected: true, workspace: "Studio", interactive: true, monitoring: false,
          state: "current", channels: [], selected: [], destination: "fixture", mentions: [{
            id: "one", channelId: "C1", channelName: "launch", messageTs: "123", threadTs: "123",
            userId: "U1", author: "Sky", text: "Check Friday", at: new Date().toISOString(),
            url: "https://example.slack.com/archives/C1/p123", replies: 0,
          }] } },
      chat: { id: "a", turns: [] }, send: vi.fn(), clearChat: vi.fn(), change: vi.fn(),
    }), root));
    expect(root.textContent).not.toContain("Check Friday");
    expect(root.textContent).not.toContain("No open items");
    const button = [...root.querySelectorAll("nav button")].find(el => el.textContent.includes("Inbox"));
    expect(button?.textContent).toContain("1");
    await act(async () => (button as HTMLButtonElement).click());
    expect(root.textContent).toContain("Check Friday");
    await act(async () => root.querySelector<HTMLButtonElement>(".slack-mentions button")!.click());
    expect(root.textContent).toContain("Send this thread and question to fixture");
    await act(async () => root.querySelector<HTMLButtonElement>(".slack-back")!.click());
    expect(root.textContent).not.toContain("Private reply draft");
  } finally { render(null, root); }
});
