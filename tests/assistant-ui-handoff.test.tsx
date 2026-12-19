// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import type { Express } from "express";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { registerAssistantSimulation } from "../src/server/routes/assistant.ts";
import type { AssistantSimulation } from "../src/shared/assistant-simulation.ts";
import { ui } from "../src/ui/app/state.ts";
import { api } from "../src/ui/data/api.ts";
import { Assistant } from "../src/ui/features/assistant/view.tsx";

vi.mock("../src/ui/data/api.ts", () => ({ api: vi.fn() }));

const root = document.createElement("div");
const request = vi.mocked(api);
const sessionId = crypto.randomUUID();
const choice = { source: "engineering", target: crypto.randomUUID(), revision: 1, mapping: "a".repeat(64) };

async function inbox(engineering: unknown = choice, feedback = true, handoff = true) {
  ui.assistantEnabled = true;
  ui.view = "assistant";
  let data!: AssistantSimulation;
  registerAssistantSimulation({
    get(path, handler) {
      if (path === "/api/assistant") handler({}, {
        set() { return this; },
        json(value: AssistantSimulation) { data = structuredClone(value); }
      });
    }
  } as Express);
  Object.assign(data, { handoff });
  if (feedback) data.feedback = { sessionId, receipt: null };
  const check = vi.fn(async () => data);
  function refresh(value: unknown) {
    data = Object.assign({}, data, { engineering: value });
    render(h(Assistant, { data, retry: () => {}, check }), root);
  }
  refresh(engineering);
  await act(async () => root.querySelector<HTMLButtonElement>('[aria-label="Inbox"]')!.click());
  check.mockClear();
  return { check, refresh, title: data.proposal.title };
}

function review() {
  return root.querySelector<HTMLButtonElement>('[aria-label="Open review"]');
}

afterEach(() => {
  render(null, root);
  ui.view = "home";
  ui.assistantEnabled = false;
  vi.resetAllMocks();
});

const preview = {
  state: "preview", confirmationId: crypto.randomUUID(), intent: "b".repeat(64), project: crypto.randomUUID(),
  target: choice.target, revision: 1, workflowDigest: "c".repeat(64), grant: crypto.randomUUID(), verb: "review_feature"
};
const recorded = { state: "recorded", intent: preview.intent, receiptId: crypto.randomUUID() };

function button(text: string) {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(item => item.textContent === text);
}

async function click(text: string, result: unknown) {
  request.mockResolvedValueOnce(result);
  expect(button(text)).toBeDefined();
  await act(async () => button(text)!.click());
}

it("previews only the enrolled review and saves a local receipt on explicit confirmation", async () => {
  await inbox();
  expect(review()).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
  await click("Preview handoff", preview);
  for (const value of [preview.project, preview.target, preview.workflowDigest, "Code Feature", "Revision 1"]) {
    expect(root.textContent).toContain(value);
  }
  expect(request).toHaveBeenCalledTimes(1);
  await click("Confirm dry run", recorded);
  const base = { version: 1, sessionId, choice, verb: preview.verb };
  expect(request.mock.calls.map(([url, opts]) => [url, opts?.method, JSON.parse(String(opts?.body))])).toEqual([
    ["/api/assistant/handoff", "POST", { ...base, operation: "preview" }],
    ["/api/assistant/handoff", "POST", { ...base, operation: "confirm", confirmationId: preview.confirmationId, preview }]
  ]);
  expect(root.textContent).toContain(recorded.receiptId);
});

it("cancels the exact preview without recording a receipt", async () => {
  await inbox();
  await click("Preview handoff", preview);
  await click("Cancel", { state: "cancelled" });
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toEqual({
    version: 1, sessionId, choice, operation: "cancel", confirmationId: preview.confirmationId, verb: preview.verb
  });
  expect(button("Confirm dry run")).toBeUndefined();
  expect(button("Preview handoff")).toBeDefined();
});

it.each([{ target: crypto.randomUUID() }, { revision: 2 }, { workflowDigest: "bad" }, { approve: true }])(
  "refreshes an invalid preview %o", async change => {
    const { check } = await inbox();
    await click("Preview handoff", { ...preview, ...change });
    expect(check).toHaveBeenCalledOnce();
    expect(button("Confirm dry run")).toBeUndefined();
    expect(root.querySelector('[role="alert"]')).toBeTruthy();
  });

it("rejects a receipt for a different intent", async () => {
  const { check } = await inbox();
  await click("Preview handoff", preview);
  await click("Confirm dry run", { ...recorded, intent: "d".repeat(64) });
  expect(root.textContent).not.toContain(recorded.receiptId);
  expect(check).toHaveBeenCalledOnce();
});

it("discards confirmation on mapping change", async () => {
  const { refresh } = await inbox();
  await click("Preview handoff", preview);
  await act(async () => refresh({ ...choice, mapping: "d".repeat(64) }));
  expect(button("Confirm dry run")).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});

it("asks a question for an unknown action", async () => {
  await inbox();
  await click("Preview handoff", { state: "clarify" });
  expect(root.textContent).toContain("?");
  expect(button("Confirm dry run")).toBeUndefined();
});

it.each([
  [choice, true, false],
  [choice, false, true],
  [{ ...choice, approval: true }, true, true]
] as const)("hides unavailable handoffs for %o feedback=%s flag=%s", async (engineering, feedback, handoff) => {
  await inbox(engineering, feedback, handoff);
  expect(button("Preview handoff")).toBeUndefined();
});

it("shows an existing receipt without another confirmation", async () => {
  await inbox();
  await click("Preview handoff", recorded);
  expect(root.textContent).toContain(recorded.receiptId);
  expect(button("Confirm dry run")).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});

it("submits a single confirmation and ignores a late receipt after withdrawal", async () => {
  const { refresh } = await inbox();
  await click("Preview handoff", preview);
  let resolve!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await act(async () => {
    button("Confirm dry run")!.click();
    button("Confirm dry run")!.click();
  });
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => refresh(null));
  await act(async () => resolve(recorded));
  expect(root.textContent).not.toContain(recorded.receiptId);
  expect(button("Confirm dry run")).toBeUndefined();
});

it("explains a failed confirmation even when the stale choice retracts", async () => {
  const { check, refresh } = await inbox();
  await click("Preview handoff", preview);
  check.mockImplementationOnce(async () => { refresh(null); return null; });
  request.mockRejectedValueOnce(new Error("conflict"));
  await act(async () => button("Confirm dry run")!.click());
  expect(button("Confirm dry run")).toBeUndefined();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("dry run");
});
