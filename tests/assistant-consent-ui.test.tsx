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

function chat(enabled = true, engineering: typeof choice | null = choice, reminder?: unknown) {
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
  Object.assign(data, { feedback: { sessionId, receipt: null }, engineering, reminder, automation: enabled });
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

const grant = {
  authority: crypto.randomUUID(), revision: 3, expiresAt: Date.UTC(2027, 1, 1), maxActive: 1,
  days: "weekdays", revoke: "Revoke reminder"
};
const offered = { ...result, consent: { kind: "confirm", confirmationId: crypto.randomUUID(), grant } };

async function offer(reply: unknown = offered) {
  chat();
  await click("Plan automation");
  request.mockResolvedValueOnce(reply);
  await send("Remind me privately");
}

it("binds explicit consent to the displayed preview and revokes from the receipt", async () => {
  await offer();
  expect(region()?.textContent).toContain(grant.authority);
  expect(button("Confirm activation")?.type).toBe("button");
  request.mockResolvedValueOnce({ state: "active", grant, confirmationId: offered.consent.confirmationId });
  await click("Confirm activation");
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toEqual({
    version: 1, sessionId, choice, operation: "confirm", preview: offered
  });
  expect(root.textContent).toContain("Reminder active");
  expect(root.textContent).toContain(grant.authority);
  expect(root.textContent).not.toContain("Inactive");
  request.mockResolvedValueOnce({ state: "revoked", grant });
  await click("Revoke reminder");
  expect(request).toHaveBeenLastCalledWith("/api/assistant/automation/consent", expect.objectContaining({
    method: "POST", body: expect.stringContaining('"operation":"revoke"')
  }));
  expect(root.textContent).toContain("Reminder revoked");
});

it("keeps typed confirmation on the planning route and wider scope inert", async () => {
  await offer();
  request.mockResolvedValueOnce({ ...result, consent: { kind: "approval_required", reason: "Outside weekdays" } });
  await send("Confirm activation");
  expect(request).toHaveBeenLastCalledWith("/api/assistant/automation", expect.anything());
  expect(root.textContent).toContain("Approval required");
  expect(button("Confirm activation")).toBeUndefined();
});

it("distinguishes refusal from cancellation", async () => {
  await offer();
  request.mockResolvedValueOnce({ state: "refused", grant, confirmationId: offered.consent.confirmationId });
  await click("Refuse activation");
  expect(root.textContent).toContain("Activation refused");
  expect(request.mock.calls[1]![1]?.body).toContain('"operation":"refuse"');
});

it("never displays activation on a mismatched receipt", async () => {
  await offer();
  request.mockResolvedValueOnce({ state: "active", grant: { ...grant, revision: 4 } });
  await click("Confirm activation");
  expect(root.querySelector('[role="alert"]')).toBeTruthy();
  expect(root.textContent).not.toContain("Reminder active");
});

it("retains the original revocation control after refusing a replacement", async () => {
  await offer();
  request.mockResolvedValueOnce({ state: "active", grant, confirmationId: offered.consent.confirmationId });
  await click("Confirm activation");
  const next = { ...grant, revision: 4 };
  const confirmationId = crypto.randomUUID();
  request.mockResolvedValueOnce({ ...result, consent: { ...offered.consent, grant: next, confirmationId } });
  await send("Later on weekdays");
  request.mockResolvedValueOnce({ state: "refused", grant: next, confirmationId });
  await click("Refuse activation");
  expect(root.textContent).toContain("Activation refused");
  expect(root.textContent).toContain("Revision 3");
  request.mockResolvedValueOnce({ state: "revoked", grant });
  await click("Revoke reminder");
  expect(JSON.parse(String(request.mock.calls[4]![1]?.body))).toEqual({
    version: 1, sessionId, choice, operation: "revoke", grant
  });
});

it("does not claim the reminder is still active after an uncertain revocation", async () => {
  await offer();
  request.mockResolvedValueOnce({ state: "active", grant, confirmationId: offered.consent.confirmationId });
  await click("Confirm activation");
  request.mockRejectedValueOnce(new Error("timeout"));
  await click("Revoke reminder");
  expect(root.querySelector('[role="alert"]')).toBeTruthy();
  expect(root.textContent).not.toContain("Reminder active");
  expect(button("Revoke reminder")).toBeTruthy();
});

it("restores a previously confirmed receipt after reload and identifies a replacement", async () => {
  chat(true, choice, grant);
  await click("Plan automation");
  expect(button("Revoke reminder")).toBeTruthy();
  request.mockResolvedValueOnce({ ...offered, consent: { ...offered.consent, grant: { ...grant, revision: 4 } } });
  await send("Try an hour later");
  expect(root.textContent).toContain("Replaces revision 3");
});

it("rejects a receipt for a competing preview with identical limits", async () => {
  await offer();
  request.mockResolvedValueOnce({ state: "active", grant, confirmationId: crypto.randomUUID() });
  await click("Confirm activation");
  expect(root.textContent).not.toContain("Reminder active");
  expect(root.querySelector('[role="alert"]')).toBeTruthy();
});

it("withdraws a pending offer on explicit cancellation", async () => {
  await offer();
  request.mockResolvedValueOnce({ state: "refused", grant, confirmationId: offered.consent.confirmationId });
  await click("Cancel automation");
  expect(request.mock.calls[1]?.[1]?.body).toContain('"operation":"refuse"');
  expect(button("Plan automation")).toBeTruthy();
});

it("keeps revocation available without an open review", async () => {
  chat(false, null, grant);
  await click("Manage reminder");
  expect(button("Confirm activation")).toBeUndefined();
  request.mockResolvedValueOnce({ state: "revoked", grant });
  await click("Revoke reminder");
  expect(root.textContent).toContain("Reminder revoked");
});
