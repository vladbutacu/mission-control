// @vitest-environment happy-dom
/* global document */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it } from "vitest";
import { Transcript } from "../src/ui/features/assistant/viewer/conversation.tsx";
import type { PersonalRecord } from "../src/assistant/personal/contract.ts";

it("shows only memories consulted for this reply, while the version is still available", () => {
  const root = document.createElement("div");
  const show = (records: PersonalRecord[]) => render(h(Transcript, {
    records, formatted: true, visible: true, pending: undefined,
    earlier: [{ text: "Earlier", answer: "Check the ticket.", memoryRefs: ["trains"] }],
    turns: [{ text: "Ideas?", answer: "Take the early train.", memoryRefs: ["trains", "forgotten"] }],
  }), root);
  try {
    show([{ ref: "trains", kind: "preference", text: "Early trains", origin: "chat", at: 1 },
      { ref: "home", kind: "fact", text: "Home address", origin: "chat", at: 2 }]);
    expect(root.querySelector("details")?.textContent).toContain("Early trains");
    expect(root.textContent).not.toContain("Home address");
    act(() => root.querySelector("button")!.click());
    expect(root.querySelector("section details")?.textContent).toContain("Early trains");
    show([]);
    expect(root.querySelector("details")).toBeNull();
    expect(root.textContent).not.toContain("Early trains");
    expect(root.textContent).toContain("Take the early train.");
  } finally { render(null, root); }
});
