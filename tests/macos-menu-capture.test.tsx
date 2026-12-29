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
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ action: "new" }));
    expect(send).not.toHaveBeenCalled();
  } finally {
    act(() => render(null, root));
    root.remove();
    if (descriptor) Object.defineProperty(window, "parent", descriptor);
    else Reflect.deleteProperty(window, "parent");
  }
});
