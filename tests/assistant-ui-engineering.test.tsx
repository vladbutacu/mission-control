// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import type { Express } from "express";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { registerAssistantSimulation } from "../src/server/routes/assistant.ts";
import type { AssistantSimulation } from "../src/shared/assistant-simulation.ts";
import { navigate } from "../src/ui/app/router.ts";
import { ui } from "../src/ui/app/state.ts";
import { api } from "../src/ui/data/api.ts";
import { Assistant } from "../src/ui/features/assistant/view.tsx";

vi.mock("../src/ui/data/api.ts", () => ({ api: vi.fn() }));
vi.mock("../src/ui/app/router.ts", () => ({ navigate: vi.fn() }));

const root = document.createElement("div");
const request = vi.mocked(api);
const sessionId = crypto.randomUUID();
const taskId = crypto.randomUUID();
const choice = { source: "engineering", target: crypto.randomUUID(), revision: 1, mapping: "a".repeat(64) };

async function inbox(engineering: unknown = choice, feedback = true) {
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

it("opens only the verified task from the mixed Inbox without sending private data", async () => {
  const { title } = await inbox();
  expect(root.textContent).toContain(title);
  expect(root.textContent).toContain("Open · 2");
  expect(root.textContent).toContain("Engineering");
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce({ taskId });
  await act(async () => {
    review()!.click();
    review()!.click();
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith("/api/assistant/open-review", expect.objectContaining({
    method: "POST", body: expect.any(String)
  }));
  expect(JSON.parse(String(request.mock.calls[0]![1]?.body))).toEqual({ version: 1, sessionId, choice });
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith("task", taskId));
});

it.each([{ taskId: "../other" }, { taskId, approve: true }, null])("refuses invalid review response %o", async result => {
  const { check } = await inbox();
  request.mockResolvedValueOnce(result);
  await act(async () => review()!.click());
  expect(navigate).not.toHaveBeenCalled();
  expect(check).toHaveBeenCalledTimes(1);
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("review");
});

it("retracts a resolved review on conflict and keeps the private decision", async () => {
  const { check, refresh, title } = await inbox();
  check.mockImplementationOnce(async () => { refresh(null); return null; });
  request.mockRejectedValueOnce(new Error("conflict"));
  await act(async () => review()!.click());
  expect(navigate).not.toHaveBeenCalled();
  expect(review()).toBeNull();
  expect(root.textContent).toContain(title);
  expect(root.textContent).toContain("Open · 1");
  expect(root.querySelector('[role="alert"]')).toBeTruthy();
});

it.each(["chat", "revision", "route"])("ignores delayed navigation after a %s change", async change => {
  const { refresh } = await inbox();
  let resolve!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await act(async () => review()!.click());
  await act(async () => {
    if (change === "chat") root.querySelector<HTMLButtonElement>("nav button")!.click();
    if (change === "revision") refresh({ ...choice, revision: 2 });
    if (change === "route") ui.view = "home";
  });
  await act(async () => resolve({ taskId }));
  await vi.dynamicImportSettled();
  expect(navigate).not.toHaveBeenCalled();
});

it.each([true, false])("hides untrusted reviews with feedback enabled=%s", async feedback => {
  await inbox(feedback ? { ...choice, approval: true } : choice, feedback);
  expect(review()).toBeNull();
  expect(root.textContent).toContain("Open · 1");
});

it("keeps the conflict alert through a replacement review until explicit retry", async () => {
  const { check, refresh } = await inbox();
  const replacement = { ...choice, revision: 2, mapping: "b".repeat(64) };
  check.mockImplementationOnce(async () => { refresh(replacement); return null; });
  request.mockRejectedValueOnce(new Error("conflict")).mockResolvedValueOnce({ taskId });
  await act(async () => review()!.click());
  expect(navigate).not.toHaveBeenCalled();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("review");
  await act(async () => review()!.click());
  expect(root.querySelector('[role="alert"]')).toBeNull();
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body)).choice).toEqual(replacement);
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith("task", taskId));
});
