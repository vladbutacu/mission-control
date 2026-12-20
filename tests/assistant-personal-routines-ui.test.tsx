// @vitest-environment happy-dom
/* global document, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { PersonalSchedule } from "../src/ui/features/assistant/viewer/personal-schedule.js";
import { ProposalReview } from "../src/ui/features/assistant/viewer/personal-memory.js";
import type { PersonalRoutine } from "../src/assistant/personal/contract.ts";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.tsx";

it("reviews a changed interval and allows removal only after confirmation", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const action = vi.fn();
  const click = (name: string) => act(async () => {
    const button = [...root.querySelectorAll("button")].find(row => row.textContent?.trim() === name);
    expect(button, name).toBeDefined();
    button!.click();
  });
  const next = Date.UTC(2026, 11, 17, 15, 30);
  const check = { text: "Review Inbox and open follow-ups", next, expires: next + 86400000 };
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "Europe/Amsterdam", sources: [], reminders: [],
        proposal: { ...check, ref: "pending", kind: "routine", minutes: 45, replace: "current", prior: { minutes: 30, state: "active" } },
        routines: [{ ...check, ref: "current", minutes: 30, state: "active",
          history: [{ at: next - 1800000, description: "Two open items" }] }],
      },
      chat: { turns: [] }, send: vi.fn(), clearChat: vi.fn(), act: action,
    }), root));
    const review = root.querySelector(".proposal-review");
    for (const text of ["Europe/Amsterdam", "30 minutes", "45 minutes", "60 checks", "30 days", "No alerts"]) {
      expect(review?.textContent).toContain(text);
    }
    await click("Update check");
    expect(action).toHaveBeenCalledWith("confirm", "pending");
    await click("Schedule");
    expect(root.querySelector(".personal-schedule article > details")?.textContent).toContain("Two open items");
    await act(async () => root.querySelector(".schedule-tools summary")!.click());
    await click("Pause");
    expect(action).toHaveBeenCalledWith("pause", "current");
    await click("Remove");
    expect(action).not.toHaveBeenCalledWith("remove-routine", "current");
    await click("Remove check");
    expect(action).toHaveBeenCalledWith("remove-routine", "current");
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

async function openEditor(overrides: Partial<PersonalRoutine> = {}) {
  const root = document.createElement("main");
  document.body.append(root);
  const action = vi.fn().mockResolvedValue(undefined);
  const now = Date.now();
  const next = now + 30 * 60000;
  const row: PersonalRoutine = { ref: "one", text: "Inbox", state: "active", minutes: 30, next, expires: now + 2 * 86400000,
    lastRun: now, history: [{ at: now, description: "Two open items" }], ...overrides };
  const display = (current: PersonalRoutine) => act(async () => render(h(PersonalSchedule, {
    profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [],
      routines: [current, { ...row, ref: "two", minutes: 45 }] }, act: action,
  }), root));
  const click = (name: string) => act(async () => {
    const button = Array.from(root.querySelectorAll("button")).find(b => (b.getAttribute("aria-label") ?? b.textContent) === name);
    expect(button, name).toBeTruthy();
    button!.click();
  });
  const field = () => root.querySelector<HTMLInputElement>("#routine-minutes")!;
  const type = (value: string) => act(async () => {
    field().value = value;
    field().dispatchEvent(new Event("input"));
  });
  await display(row);
  await click("Edit recurring check");
  return { root, display, click, field, type, now, row, action, close: () => { act(() => render(null, root)); root.remove(); } };
}

it("previews the next check and saves only the confirmed cadence once", async () => {
  const { root, click, field, type, now, row, action, close } = await openEditor();
  try {
    expect(field().value).toBe("30");
    expect(root.querySelector("article")?.textContent).toContain("Last run");
    await type("25");
    await click("Cancel");
    expect(action).not.toHaveBeenCalled();
    await click("Edit recurring check");
    expect(field().value).toBe("30");
    await type("17");
    const next = now + 17 * 60000;
    expect(root.querySelector("dialog[open] time")?.getAttribute("datetime")).toBe(new Date(next).toISOString());
    await act(async () => {
      const form = root.querySelector("dialog[open] form")!;
      form.dispatchEvent(new Event("submit"));
      form.dispatchEvent(new Event("submit"));
    });
    expect(action.mock.calls).toEqual([["edit-routine", "one", { minutes: 17, previousNext: row.next, next }]]);
  } finally { close(); }
});

it("keeps a paused check paused and separate from renewal even at the upper limit", async () => {
  const { root, click, type, action, close } = await openEditor({ state: "paused", renewal: true, next: null });
  try {
    await type("1440");
    expect(root.querySelector("dialog[open]")?.textContent).toContain("Renewal required");
    await click("Save");
    expect(action.mock.calls).toEqual([["edit-routine", "one", { minutes: 1440, previousNext: null, next: null }]]);
  } finally { close(); }
});

it("blocks invalid, duplicate, unchanged and out-of-grant choices and rejects a competing run", async () => {
  const { root, display, click, type, row, action, close } = await openEditor({ expires: Date.now() + 3600000 });
  try {
    for (const value of ["30", "4", "5.5", "1441", "45", "90"]) {
      await type(value);
      await click("Save");
      expect(root.querySelector("dialog[open] [role=alert]"), value).toBeTruthy();
    }
    await type("5");
    expect(root.querySelector("dialog[open] [role=alert]")).toBeNull();
    await display({ ...row, next: row.next! + 1800000 });
    expect(root.querySelector("dialog[open] button[type=submit]")).toBeNull();
    expect(action).not.toHaveBeenCalled();
  } finally { close(); }
});

it("distinguishes changing a paused interval from granting a new run budget", async () => {
  const root = document.createElement("main");
  const proposal = { kind: "routine" as const, ref: "review", text: "Inbox", replace: "current",
    expires: Date.now() + 86400000, prior: { state: "paused" as const, minutes: 30, next: null } };
  try {
    await act(async () => render(h(ProposalReview, { timeZone: "UTC", act: vi.fn(),
      proposal: { ...proposal, minutes: 15, next: null } }), root));
    expect(root.textContent).toContain("Stays paused");
    expect(root.textContent).toContain("Update check");
    expect(root.textContent).not.toContain("First run");
    expect(root.textContent).toContain("Existing approval limits still apply");
    await act(async () => render(h(ProposalReview, { timeZone: "UTC", act: vi.fn(),
      proposal: { ...proposal, minutes: 30, next: Date.now() + 1800000, renew: true } }), root));
    expect(root.textContent).toContain("Renew check");
    expect(root.textContent).toContain("Resumes on renewal");
    expect(root.textContent).toContain("60 checks");
  } finally { act(() => render(null, root)); }
});

it("warns before a paused check would need a new approval", async () => {
  const { root, click, type, action, close } = await openEditor({
    state: "paused", minutes: 15, next: null, expires: Date.now() + 45 * 60_000,
  });
  try {
    await type("60");
    await click("Save");
    expect(action).not.toHaveBeenCalled();
    expect(root.querySelector("dialog[open] [role=alert]")).toBeTruthy();
    await type("20");
    await click("Save");
    expect(action).toHaveBeenCalledWith("edit-routine", "one", { minutes: 20, previousNext: null, next: null });
  } finally { close(); }
});

it.each([30, 20])("saves a new title with a %i minute interval", async minutes => {
  const { root, click, type, now, row, action, close } = await openEditor();
  try {
    const field = root.querySelector<HTMLInputElement>("#routine-title")!;
    expect(field.value).toBe(row.text);
    expect(root.querySelector("dialog")?.textContent).toContain("Review Inbox and open follow-ups");
    for (const title of ["  ", "Café du matin"]) {
      await act(async () => { field.value = title; field.dispatchEvent(new Event("input")); });
      await type(String(minutes));
      await click("Save");
      if (!title.trim()) expect(action).not.toHaveBeenCalled();
    }
    expect(action.mock.calls).toEqual([["edit-routine", row.ref,
      { text: "Café du matin", minutes, previousNext: row.next, next: now + minutes * 60000 }]]);
  } finally { close(); }
});
