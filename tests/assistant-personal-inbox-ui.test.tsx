// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.tsx";

it("keeps drafts separate while inspecting, discussing and dismissing advice", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const send = vi.fn();
  const action = vi.fn();
  const click = (label: string) => act(async () => {
    const button = [...root.querySelectorAll("button")].find(row => row.textContent?.includes(label));
    expect(button, label).toBeDefined();
    button!.click();
  });
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [], monitoring: "delayed", previousGap: true,
        inbox: [{ ref: "one", title: "Lunch moved", detail: "Check the time", at: 123456789,
          source: { provider: "Calendar", account: "fixture@example.invalid", calendar: "Team", summary: "Lunch at noon" } }],
      },
      chat: { turns: [] }, send, clearChat: vi.fn(), act: action,
    }), root));
    expect(root.querySelector("#inboxOpenCount")?.textContent).not.toContain("1 open");
    expect(root.querySelector("button[aria-label=Inbox] .count")).toBeNull();
    const input = root.querySelector("input")!;
    await act(async () => {
      input.value = "General draft";
      input.dispatchEvent(new Event("input"));
    });
    await click("Inbox");
    expect(root.textContent).toContain("delayed");
    expect(root.textContent).toContain("earlier updates");
    expect(root.textContent).not.toContain("Check the time");
    await click("Lunch moved");
    expect(root.querySelector("details")?.textContent).toContain("Lunch at noon");
    await click("Discuss");
    expect(input.value).toBe("");
    expect(root.querySelector(".context")?.textContent).toContain("Lunch moved");
    await act(async () => [...root.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "Clear topic")!.click());
    expect(input.value).toBe("General draft");
    await click("Inbox");
    await click("Dismiss");
    expect(action).toHaveBeenCalledWith("dismiss", "one");
    expect(send).not.toHaveBeenCalled();
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("resumes the saved discussion under Inbox and returns to the previous general draft", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const change = vi.fn(async () => {});
  const send = vi.fn();
  const general = { id: "general", revision: 3, draftRevision: 1, title: "Plans" };
  const saved = { id: "saved", revision: 4, draftRevision: 0, title: "Lunch", topic: "opaque" };
  const conversations = [saved, { ...general, id: "other" }];
  const draw = (discussion: boolean) => act(async () => render(h(PersonalReader, {
    profile: {
      dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [],
      inbox: [{ ref: "opaque", title: "Lunch moved", detail: "Check the time", at: 123456789,
        source: { provider: "Calendar", account: "team@example.invalid", summary: "Lunch at noon" } }],
    },
    chat: discussion ? { ...saved, conversations, turns: [{ text: "I'm a guest", answer: "Understood" }] }
      : { ...general, conversations, turns: [{ text: "Unrelated plans", answer: "Friday" }], draft: "General draft" },
    change, send, clearChat: vi.fn(),
  }), root));
  const click = (label: string) => act(async () => {
    const button = [...root.querySelectorAll("button")].find(row => row.textContent?.includes(label));
    expect(button, label).toBeDefined();
    button!.click();
  });
  try {
    await draw(false);
    await click("Inbox");
    await click("Lunch moved");
    await click("Resume discussion");
    expect(change).toHaveBeenCalledWith({ id: "general", revision: 3, action: "discuss", target: "opaque" });
    expect(root.textContent).not.toContain("Unrelated plans");
    await draw(true);
    expect(root.querySelector("nav [aria-pressed=true]")?.textContent).toContain("Inbox");
    expect(root.querySelector("[hidden] [role=log]")).toBeNull();
    expect(root.textContent).toContain("I'm a guest");
    expect(root.querySelector(".context")).toBeNull();
    const context = root.querySelector(".conversation > article");
    expect(context?.textContent).toContain("Lunch moved");
    expect(context?.textContent).toContain("Check the time");
    expect(context?.querySelector("details")?.textContent).toContain("team@example.invalid");
    await click("Back to Inbox");
    await click("Resume discussion");
    expect(root.querySelector("[role=log]")?.textContent).toContain("Understood");
    await click("Chat");
    expect(change).toHaveBeenLastCalledWith({ id: "saved", revision: 4, action: "select", target: "general" });
    expect(root.textContent).not.toContain("I'm a guest");
    await draw(false);
    expect(root.querySelector("input")?.value).toBe("General draft");
    expect(send).not.toHaveBeenCalled();
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("keeps a withdrawn discussion readable without allowing edits or new messages", async () => {
  const root = document.createElement("div");
  const send = vi.fn();
  const change = vi.fn();
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [], monitoring: "current",
        inbox: [{ ref: "replacement", title: "Lunch moved", detail: "Check the time", at: 123456789,
          source: { provider: "Calendar", account: "team@example.invalid" } }],
      },
      chat: { id: "saved", revision: 3, topic: "original", draft: "Pending question",
        turns: [{ id: "first", text: "I'm a guest", answer: "Understood" }] },
      change, send, clearChat: vi.fn(),
    }), root));
    expect(root.querySelector("[role=log]")?.textContent).toContain("I'm a guest");
    expect(root.querySelector("[role=alert]")?.textContent).toContain("This item changed");
    expect(root.querySelector("nav [aria-pressed=true]")?.textContent).toContain("Inbox");
    expect(root.querySelector(".discussion-header")?.textContent).toContain("Back to Inbox");
    expect(root.querySelector(".chat-list")).toBeNull();
    expect(root.querySelector("input")?.value).toBe("Pending question");
    expect(root.querySelector("input")?.readOnly).toBe(true);
    expect(root.querySelector(".version-tools")).toBeNull();
    expect(root.querySelector<HTMLButtonElement>(".send")?.disabled).toBe(true);
    await act(async () => { root.querySelector(".composer form")!.dispatchEvent(new Event("submit")); });
    expect(send).not.toHaveBeenCalled();
    await act(async () => { root.querySelector<HTMLButtonElement>("nav button")!.click(); });
    expect(change).toHaveBeenLastCalledWith({ id: "saved", revision: 3, action: "new" });
    expect(root.querySelector(".composer")).toBeNull();
    expect(root.textContent).not.toContain("I'm a guest");
  } finally {
    act(() => render(null, root));
  }
});
