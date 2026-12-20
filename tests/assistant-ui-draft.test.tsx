// @vitest-environment happy-dom
/* global document */
import type { Express } from "express";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { registerAssistantSimulation } from "../src/server/routes/assistant.ts";
import type { AssistantSimulation } from "../src/shared/assistant-simulation.ts";
import { api } from "../src/ui/data/api.ts";
import { Assistant } from "../src/ui/features/assistant/view.tsx";

vi.mock("../src/ui/data/api.ts", () => ({ api: vi.fn() }));

const root = document.createElement("div");
const request = vi.mocked(api);
const sessionId = crypto.randomUUID();
const confirmationId = crypto.randomUUID();
const base = { version: 1, sessionId, proposalId: "delivery", expectedRevision: 1 };

function openDecision() {
  let data!: AssistantSimulation;
  registerAssistantSimulation({
    get(path, handler) {
      if (path === "/api/assistant") handler({}, {
        set() { return this; },
        json(value: AssistantSimulation) { data = structuredClone(value); }
      });
    }
  } as Express);
  data.feedback = { sessionId, receipt: null };
  render(h(Assistant, { data, retry: () => {}, check: async () => data, initial: "decision" }), root);
  const { from, destination, detail, revision } = data.proposal;
  return { confirmationId, from, destination, detail, revision };
}

function button(label: string) {
  return Array.from(root.querySelectorAll("button")).find(item => item.textContent === label);
}

afterEach(() => {
  render(null, root);
  request.mockReset();
});

it("requires a separate click to save the exact local draft after review", async () => {
  const preview = openDecision();
  request.mockResolvedValueOnce(preview).mockResolvedValueOnce({ status: "saved", confirmationId });
  expect(button("Save local draft")).toBeUndefined();
  expect(button("Review local draft")).toBeDefined();
  await act(async () => button("Review local draft")!.click());
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("/api/assistant/action", expect.objectContaining({
    method: "POST", body: expect.any(String)
  }));
  expect(JSON.parse(String(request.mock.calls[0]![1]?.body))).toEqual({ ...base, operation: "preview" });
  for (const text of [preview.from, preview.destination, preview.detail, "Version 1", "No email"]) {
    expect(root.textContent).toContain(text);
  }
  await act(async () => button("Save local draft")!.click());
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toEqual({ ...base, operation: "confirm", confirmationId });
  expect(root.textContent).toContain("Local draft saved");
  expect(button("Save local draft")).toBeUndefined();
});

it("cancels the reviewed draft once and leaves local ratings available", async () => {
  request.mockResolvedValueOnce(openDecision()).mockResolvedValueOnce({ status: "cancelled", confirmationId });
  await act(async () => button("Review local draft")!.click());
  await act(async () => {
    const cancel = button("Cancel")!;
    cancel.click();
    cancel.click();
    button("Save local draft")?.click();
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toEqual({ ...base, operation: "cancel", confirmationId });
  expect(root.textContent).toContain("Review cancelled");
  expect(button("Would approve")?.disabled).toBe(false);
  expect(button("Save local draft")).toBeUndefined();
});

it.each([{ revision: 2 }, { destination: "other@example.com" }, { detail: "Changed" }, { confirmationId: "" }])(
  "rejects a mismatched preview %o", async change => {
    request.mockResolvedValueOnce({ ...openDecision(), ...change });
    await act(async () => button("Review local draft")!.click());
    expect(root.querySelector('[role="alert"]')).toBeTruthy();
    expect(button("Save local draft")).toBeUndefined();
  });

it("discards the confirmation after an unexpected receipt", async () => {
  request.mockResolvedValueOnce(openDecision()).mockResolvedValueOnce({ status: "cancelled", confirmationId });
  await act(async () => button("Review local draft")!.click());
  await act(async () => button("Save local draft")!.click());
  expect(root.querySelector('[role="alert"]')).toBeTruthy();
  expect(root.textContent).not.toContain("Local draft saved");
  expect(button("Save local draft")).toBeUndefined();
});

it("rejects a saved receipt for a different confirmation", async () => {
  request.mockResolvedValueOnce(openDecision()).mockResolvedValueOnce({ status: "saved", confirmationId: crypto.randomUUID() });
  await act(async () => button("Review local draft")!.click());
  await act(async () => button("Save local draft")!.click());
  expect(root.querySelector('[role="alert"]')).toBeTruthy();
  expect(root.textContent).not.toContain("Local draft saved");
});
