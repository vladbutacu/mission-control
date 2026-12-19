// @vitest-environment happy-dom
/* global document, HTMLButtonElement, HTMLInputElement */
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
const choice = { source: "engineering", target: crypto.randomUUID(), revision: 1, mapping: "a".repeat(64) } as const;
const preview = {
  source: "Project A", trigger: "Weekdays at 09:30", condition: "Review needed", action: "Notify me",
  scope: "My open pull requests", coverage: "Local records", runs: ["Monday", "Tuesday", "Wednesday"]
};
const result = { kind: "preview", draft: { version: 1, enabled: false, preview }, continuation: "edit" };
const region = () => root.querySelector('[aria-label="Automation preview"]');
const button = (label: string) => Array.from(root.querySelectorAll<HTMLButtonElement>("button"))
  .find(item => item.textContent === label || item.getAttribute("aria-label") === label);

function chat(enabled = true, engineering = choice) {
  document.body.append(root);
  let data!: AssistantSimulation;
  registerAssistantSimulation({
    get(path, handler) {
      if (path === "/api/assistant") handler({}, {
        set() { return this; },
        json(value: AssistantSimulation) { data = structuredClone(value); }
      });
    }
  } as Express);
  Object.assign(data, { feedback: { sessionId, receipt: null }, engineering, automation: enabled });
  render(h(Assistant, { data, retry() {}, check: async () => data }), root);
}

async function click(label: string) {
  expect(button(label), label).toBeTruthy();
  await act(async () => button(label)!.click());
}

async function send(message: string) {
  const box = root.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    box.value = message;
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Send message");
}

afterEach(() => {
  render(null, root);
  root.remove();
  vi.resetAllMocks();
});

it("asks about ownership, previews three runs and edits only with the current continuation", async () => {
  chat();
  await click("Plan automation");
  request.mockResolvedValueOnce({ kind: "clarify", question: "Whose PRs?", continuation: "answer" });
  await send("Watch open PRs");
  expect(root.textContent).toContain("Whose PRs?");
  expect(region()).toBeNull();
  request.mockResolvedValueOnce(result);
  await send("Mine");
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toEqual({
    version: 1, sessionId, choice, message: "Mine", continuation: "answer"
  });
  for (const value of ["Inactive", ...Object.values(preview).flat()]) expect(region()?.textContent).toContain(value);
  expect(region()?.querySelector("button")).toBeNull();
  request.mockResolvedValueOnce({ ...result, draft: { version: 1, enabled: false, preview: { ...preview, trigger: "At 08:30" } } });
  await send("Earlier");
  expect(region()?.textContent).toContain("At 08:30");
  expect(region()?.textContent).not.toContain("09:30");
  expect(request).toHaveBeenLastCalledWith("/api/assistant/automation", expect.objectContaining({
    method: "POST", body: expect.stringContaining('"continuation":"edit"')
  }));
  await click("Cancel automation");
  expect(root.textContent).not.toContain("Simulated pull request watch");
  expect(root.textContent).not.toContain("Check open PRs");
  expect(region()).toBeNull();
  await send("Normal chat");
  expect(request).toHaveBeenCalledTimes(3);
});

it.each(["unsupported", "conflict", "invalid", "active"])("removes the previous preview on %s", async kind => {
  chat();
  await click("Plan automation");
  request.mockResolvedValueOnce(result);
  await send("Watch mine");
  expect(region()).toBeTruthy();
  if (kind === "conflict") request.mockRejectedValueOnce(new Error("conflict"));
  else request.mockResolvedValueOnce(kind === "unsupported" ? { kind, reason: "Unknown connector" }
    : kind === "active" ? { ...result, draft: { ...result.draft, enabled: true } }
    : { ...result, draft: { version: 1, enabled: false, preview: { ...preview, runs: [] } } });
  await send("Change scope");
  expect(region()).toBeNull();
  expect(root.textContent).toContain(kind === "unsupported" ? "Unknown connector" : "Couldn’t verify");
  request.mockResolvedValueOnce(result);
  await send("Start again");
  expect(JSON.parse(String(request.mock.calls[2]![1]?.body))).not.toHaveProperty("continuation");
});

it("discards a late preview after cancellation", async () => {
  chat();
  await click("Plan automation");
  let finish!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await send("Watch mine");
  await click("Cancel automation");
  expect(root.textContent).not.toContain("Simulated pull request watch");
  expect(root.textContent).not.toContain("Check open PRs");
  await click("Plan automation");
  await act(async () => finish(result));
  expect(region()).toBeNull();
});

it("requires an enabled, unlinked chat", async () => {
  chat(false);
  expect(button("Plan automation")).toBeUndefined();
  chat();
  await act(async () => root.querySelector<HTMLButtonElement>(".suggestion")!.click());
  await click("Discuss");
  expect(button("Plan automation")).toBeUndefined();
});
