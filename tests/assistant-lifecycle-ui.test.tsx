// @vitest-environment happy-dom
/* global document, HTMLButtonElement, HTMLInputElement, KeyboardEvent */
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
const button = (label: string) => Array.from(root.querySelectorAll<HTMLButtonElement>("button"))
  .find(item => item.textContent === label || item.getAttribute("aria-label") === label);

function chat(refresh = () => item) {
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
  Object.assign(data, { feedback: { sessionId, receipt: null }, engineering: choice, automation: true, lifecycle: item });
  function draw() {
    render(h(Assistant, { data, retry() {}, check: async () => {
      data = Object.assign({ ...data }, { lifecycle: refresh() });
      draw();
      return data;
    } }), root);
  }
  draw();
  return () => {
    data = Object.assign({ ...data }, { lifecycle: refresh() });
    draw();
  };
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

const reference = { id: crypto.randomUUID(), revision: 1, snapshot: "private-version" };
const item: import("../src/shared/assistant-lifecycle.ts").ManagedRule = {
  ...reference, state: "active", title: "Check pending reviews", permissions: "Private Inbox",
  nextRun: Date.UTC(2026, 11, 18, 8, 30), trigger: { time: "09:30", days: "weekdays", zone: "Europe/Amsterdam" },
  allowed: ["pause"], reason: "Pending review", history: [], lastChange: "Activated", expiresAt: Date.UTC(2027, 0, 1)
};

it("asks about the inventory without attaching an arbitrary reminder", async () => {
  chat();
  request.mockResolvedValueOnce({ kind: "inventory", item });
  await send("What is running?");
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body ?? "{}"))).toEqual({
    version: 1, sessionId, operation: "ask", message: "What is running?"
  });
  expect(root.querySelector(".conversation")?.textContent).toContain("09:30");
  expect(root.textContent).not.toContain(reference.id);
});

const quote = { reference, change: { operation: "pause" }, preparedAt: 1, summary: "Pause the review reminder?", nextRun: null };
const confirmationId = crypto.randomUUID();
const proposal = { kind: "proposal", quote, confirmationId };
const paused: typeof item = { ...item, revision: 2, state: "paused", nextRun: null, allowed: ["resume"], snapshot: "after" };

it("shares an explicit proposal and verified result across Chat and Schedule", async () => {
  chat(() => paused);
  await click("Discuss reminder");
  request.mockResolvedValueOnce(proposal);
  await send("Pause this");
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
    version: 1, sessionId, operation: "ask", reference, message: "Pause this"
  });
  await click("Schedule");
  expect(request).toHaveBeenCalledTimes(1);
  const aside = root.querySelector("aside")!;
  expect(aside.textContent).toContain(quote.summary);
  request.mockResolvedValueOnce({ kind: "changed", confirmationId, item: paused });
  await act(async () => Array.from(aside.querySelectorAll("button")).find(b => b.textContent === "Confirm change")!.click());
  await act(async () => { await Promise.resolve(); });
  expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
    version: 1, sessionId, operation: "confirm", quote, confirmationId
  });
  for (const selector of ["aside", ".conversation"]) {
    expect(root.querySelector(selector)?.textContent).toContain("Reminder updated.");
    expect(root.querySelector(selector)?.textContent).toContain("Resume");
  }
  await click("Close schedule");
  expect(document.activeElement).toBe(button("Schedule"));
});

it.each([
  { confirmationId: "another", item: paused },
  { confirmationId, item: { ...paused, id: "another" } },
  { confirmationId, item: { ...paused, state: "active" } },
  { confirmationId, item: { ...paused, revision: 1 } }
])("rejects a mismatched receipt %#", async invalid => {
  chat(() => paused);
  request.mockResolvedValueOnce(proposal).mockResolvedValueOnce({ kind: "changed", ...invalid });
  await click("Pause");
  await click("Confirm change");
  expect(root.textContent).not.toContain("Reminder updated.");
  expect(root.querySelector("[role=alert]")?.textContent).toContain("Couldn’t verify");
});

it("disables a stale confirmation when Schedule has changed", async () => {
  const update = chat(() => paused);
  request.mockResolvedValueOnce(proposal);
  await click("Pause");
  expect(button("Confirm change")).toBeTruthy();
  await act(async () => update());
  expect(button("Confirm change")).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});

it("retains a draft, filter and underlying position when closing from Inbox", async () => {
  chat();
  const input = root.querySelector("input")!;
  await act(async () => {
    input.value = "Keep this";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Inbox");
  const flow = root.querySelector(".flow")!;
  flow.scrollTop = 67;
  await click("Schedule");
  await click("Recurring");
  await act(async () => button("Recurring")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })));
  expect(document.activeElement).toBe(button("Schedule"));
  expect(flow.scrollTop).toBe(67);
  await click("Schedule");
  expect(button("Recurring")?.getAttribute("aria-pressed")).toBe("true");
  await click("Close schedule");
  await click("Chat");
  expect(root.querySelector("input")!.value).toBe("Keep this");
});

it("keeps keyboard focus inside Schedule through a proposal and cancellation", async () => {
  chat();
  await click("Schedule");
  const aside = root.querySelector("aside")!;
  const local = (label: string) => Array.from(aside.querySelectorAll("button")).find(b => b.textContent === label)!;
  request.mockResolvedValueOnce(proposal).mockResolvedValueOnce({ kind: "cancelled", confirmationId });
  local("Pause").focus();
  await act(async () => local("Pause").click());
  expect(aside.contains(document.activeElement)).toBe(true);
  local("Cancel").focus();
  await act(async () => local("Cancel").click());
  expect(aside.contains(document.activeElement)).toBe(true);
  expect(aside.textContent).toContain("Change cancelled.");
});

it("keeps private identifiers out of the managed activation preview", async () => {
  chat();
  await click("Plan automation");
  request.mockResolvedValueOnce({
    kind: "preview", continuation: "another", draft: { version: 1, enabled: false, preview: {
      source: "Review status", trigger: "Weekdays", condition: "Review needed", action: "Notify me",
      scope: "Your enrolled project · linked ticket " + choice.target.slice(0, 8),
      coverage: "Local records", runs: ["Monday", "Tuesday", "Wednesday"]
    } },
    consent: { kind: "confirm", confirmationId, grant: {
      authority: reference.id, revision: 1, expiresAt: item.expiresAt, maxActive: 1, days: "weekdays", revoke: "Revoke reminder"
    } }
  });
  await send("Notify me");
  expect(button("Confirm activation")).toBeTruthy();
  expect(root.textContent).not.toContain(reference.id);
  expect(root.textContent).not.toContain(choice.target.slice(0, 8));
});

it("previews a conversational next-only edit without consuming the Chat draft", async () => {
  const active: typeof item = { ...item, allowed: ["next", "reschedule"] };
  const update = chat(() => active);
  await act(async () => update());
  const draft = root.querySelector(".composer input") as HTMLInputElement;
  await act(async () => {
    draft.value = "Keep this in Chat";
    draft.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Schedule");
  await click("Edit time");
  const input = root.querySelector("#reminderTime") as HTMLInputElement;
  await act(async () => {
    input.value = "Only next time at 10:30";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  request.mockResolvedValueOnce({ ...proposal, quote: { ...quote, summary: "Move only the next check to 10:30",
    change: { operation: "next", time: "10:30" }, nextRun: Date.UTC(2026, 11, 18, 9, 30) } });
  await click("Preview change");
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
    version: 1, sessionId, operation: "ask", reference, message: "Only next time at 10:30"
  });
  expect(root.querySelector("aside .rule-preview")?.textContent).toContain("10:30");
  expect(root.querySelector("aside")!.contains(document.activeElement)).toBe(true);
  await click("Close schedule");
  expect(draft.value).toBe("Keep this in Chat");
  expect(request).toHaveBeenCalledTimes(1);
});

it("groups the local schedule and keeps permission and secondary actions in details", async () => {
  const update = chat(() => ({ ...item, allowed: ["pause", "retire", "undo", "next"] }));
  await act(async () => update());
  const activity = root.querySelector(".conversation .activity")!;
  expect(activity.querySelector("details")?.textContent).toContain(item.permissions);
  expect(activity.querySelector("details")?.textContent).toContain("Retire");
  expect(activity.querySelector("details")?.textContent).toContain("Undo");
  expect(activity.textContent?.match(/09:30/g)).toHaveLength(1);
  expect(root.querySelector(".composer input")?.getAttribute("maxlength")).toBe("2048");
  await click("Schedule");
  expect(root.querySelector("aside")?.textContent?.match(/Scheduled/g)).toHaveLength(1);
  await click("Edit time");
  expect(root.querySelector("#reminderTime")?.getAttribute("maxlength")).toBe("2048");
});

it("keeps a watch needing attention recoverable under Paused", async () => {
  const update = chat(() => ({ ...item, state: "attention", nextRun: null, allowed: ["recover"] }));
  await act(async () => update());
  await click("Schedule");
  await click("Paused");
  const aside = root.querySelector("aside")!;
  expect(aside.textContent).toContain("Retry");
  expect(aside.textContent).not.toContain("No paused activities.");
});

it("shows both the one-off and regular times when they differ", async () => {
  const update = chat(() => ({ ...item, nextRun: Date.UTC(2026, 11, 18, 9, 15) }));
  await act(async () => update());
  const activity = root.querySelector(".conversation .activity")!;
  expect(activity.textContent).toContain("10:15");
  expect(activity.textContent).toContain("09:30");
});

it("shows the unavailable action and repair before opening details in Chat and Schedule", async () => {
  const reason = "Inbox reminders are unavailable. Restore the previous version to resume checks.";
  const update = chat(() => ({ ...item, state: "attention", nextRun: null, reason, allowed: ["retire"] }));
  await act(async () => update());
  for (const selector of [".conversation", "aside"]) {
    if (selector === "aside") await click("Schedule");
    const panel = root.querySelector(selector)!;
    expect(panel.querySelector(".activity > [role=status]")?.textContent).toContain(reason);
    expect(panel.querySelector(".activity b + strong")?.textContent).toBe("Needs attention");
    const display = panel.querySelector(".activity")!.textContent!;
    expect(display.indexOf("Needs attention")).toBeLessThan(display.indexOf(reason));
    expect(panel.textContent?.split(reason)).toHaveLength(2);
    expect(panel.querySelector("details")?.hasAttribute("open")).toBe(false);
  }
  expect(button("Retry")).toBeUndefined();
});
