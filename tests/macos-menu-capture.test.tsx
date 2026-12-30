// @vitest-environment happy-dom
/* global document, window, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.tsx";

it("focuses an empty quick capture without sending or replacing the selected draft on cancellation", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const dashboard = "http://127.0.0.1:4827";
  const host = { postMessage: vi.fn() };
  const descriptor = Object.getOwnPropertyDescriptor(window, "parent");
  Object.defineProperty(window, "parent", { configurable: true, value: host });
  const change = vi.fn().mockResolvedValue(undefined);
  const send = vi.fn();
  const row = { id: "a", title: "Appointments", revision: 3, draftRevision: 2 };
  try {
    await act(async () => render(h(PersonalReader, {
      initialPage: "chat", profile: { dashboard, model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [] },
      chat: { ...row, draft: "Tomorrow", turns: [], conversations: [row] },
      send, clearChat: vi.fn(), change,
    }), root));
    async function navigate(action: string) {
      await act(async () => {
        window.dispatchEvent(new MessageEvent("message", { origin: dashboard, source: window.parent,
          data: { type: "sam-navigate", action } }));
      });
    }
    await navigate("capture");
    await vi.waitFor(() => expect(document.activeElement === root.querySelector(".composer input")).toBe(true));
    expect(root.querySelector<HTMLInputElement>(".composer input")?.value).toBe("");
    await navigate("chats");
    expect(change).not.toHaveBeenCalled();
    await navigate("capture");
    const field = root.querySelector<HTMLInputElement>(".composer input")!;
    await act(async () => { field.value = "Explicit paste"; field.dispatchEvent(new Event("input")); });
    expect(change).not.toHaveBeenCalled();
    await act(async () => { field.value = "Edited capture"; field.dispatchEvent(new Event("input")); });
    const cancel = Array.from(root.querySelectorAll("button")).find(button => button.textContent?.trim() === "Cancel capture");
    expect(cancel).toBeTruthy();
    await act(async () => cancel!.click());
    expect(change).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLInputElement>('.composer input[aria-label="Message Sam"]')?.value).toBe("Tomorrow");
  } finally {
    act(() => render(null, root));
    root.remove();
    if (descriptor) Object.defineProperty(window, "parent", descriptor);
    else Reflect.deleteProperty(window, "parent");
  }
});

it("admits a capture only once while opening a new chat and retains it after failure", async () => {
  const { TodayComposer } = await import("../src/ui/features/assistant/viewer/today.tsx");
  const root = document.createElement("div");
  document.body.append(root);
  let reject!: (error: Error) => void;
  const run = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
  const personal = { run, text: "existing draft", pending: undefined, failed: undefined, edit: vi.fn(), submit: vi.fn() };
  try {
    await act(async () => render(h(TodayComposer, {
      chat: { id: "existing", draft: "existing draft", turns: [] }, personal: personal as never,
      capture: true, cancelCapture: vi.fn(), open: vi.fn(),
    }), root));
    const input = root.querySelector("input")!;
    await act(async () => { input.value = "Capture text"; input.dispatchEvent(new Event("input")); });
    const form = root.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { cancelable: true }));
      form.dispatchEvent(new Event("submit", { cancelable: true }));
    });
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => { reject(new Error("unavailable")); });
    expect(input.value).toBe("Capture text");
    expect(input.readOnly).toBe(false);
    expect(root.querySelector('[role="alert"]')).toBeTruthy();
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("submits the edited capture only after the new conversation is ready", async () => {
  const { TodayComposer } = await import("../src/ui/features/assistant/viewer/today.tsx");
  const root = document.createElement("div");
  document.body.append(root);
  const personal = { run: vi.fn().mockResolvedValue(undefined), text: "existing draft", pending: undefined,
    failed: undefined, edit: vi.fn(), submit: vi.fn().mockResolvedValue(true) };
  const open = vi.fn();
  const existing = { id: "existing", draft: "existing draft", turns: [] };
  try {
    await act(async () => render(h(TodayComposer, { chat: existing, personal: personal as never, capture: true, open }), root));
    const input = root.querySelector("input")!;
    await act(async () => { input.value = "First"; input.dispatchEvent(new Event("input")); });
    await act(async () => { input.value = "Edited capture"; input.dispatchEvent(new Event("input")); });
    expect(personal.run).not.toHaveBeenCalled();
    expect(personal.submit).not.toHaveBeenCalled();
    await act(async () => root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })));
    expect(personal.run).toHaveBeenCalledOnce();
    expect(personal.submit).not.toHaveBeenCalled();
    personal.text = "";
    await act(async () => render(h(TodayComposer, { chat: { id: "new", turns: [] }, personal: personal as never, capture: true, open }), root));
    expect(personal.edit).toHaveBeenCalledWith("Edited capture");
    expect(personal.submit).toHaveBeenCalledExactlyOnceWith("Edited capture");
    expect(open).toHaveBeenCalledOnce();
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("keeps a failed capture editable through the real chat handler", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const dashboard = "http://127.0.0.1:4827";
  const descriptor = Object.getOwnPropertyDescriptor(window, "parent");
  Object.defineProperty(window, "parent", { configurable: true, value: { postMessage: vi.fn() } });
  const change = vi.fn().mockResolvedValue(undefined);
  const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  try {
    await act(async () => render(h(PersonalReader, {
      profile: { dashboard, model: "fixture", destination: "model.invalid", context: "one", name: "Sam", timeZone: "UTC", sources: [] },
      chat: { id: "fresh", revision: 1, draftRevision: 0, turns: [], conversations: [] },
      send, change, clearChat: vi.fn(),
    }), root));
    await act(async () => window.dispatchEvent(new MessageEvent("message", { origin: dashboard, source: window.parent,
      data: { type: "sam-navigate", action: "capture" } })));
    const input = root.querySelector<HTMLInputElement>(".composer input")!;
    await act(async () => { input.value = "Capture to retry"; input.dispatchEvent(new Event("input")); });
    await act(async () => root.querySelector(".composer form")!.dispatchEvent(new Event("submit", { cancelable: true })));
    await vi.waitFor(() => expect(root.querySelector('.composer [role="alert"]')?.textContent).toContain("couldn’t reply"));
    const recovered = root.querySelector<HTMLInputElement>(".composer input")!;
    expect(recovered.value).toBe("Capture to retry");
    await act(async () => { recovered.value = "Edited retry"; recovered.dispatchEvent(new Event("input")); });
    await act(async () => root.querySelector(".composer form")!.dispatchEvent(new Event("submit", { cancelable: true })));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1][0]).toEqual({ text: "Edited retry" });
  } finally {
    act(() => render(null, root));
    root.remove();
    if (descriptor) Object.defineProperty(window, "parent", descriptor);
    else Reflect.deleteProperty(window, "parent");
  }
});
