// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.tsx";
import { GoogleReceipt } from "../src/ui/features/assistant/viewer/personal-google.tsx";

it("keeps Google edits separate from execution and never offers to retry an unknown outcome", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const action = vi.fn();
  const button = (label: string) => [...root.querySelectorAll("button")].find(row => row.textContent?.trim() === label);
  const click = (name: string) => act(async () => {
    expect(button(name), name).toBeDefined();
    button(name)!.click();
  });
  const mail = { kind: "mail" as const, account: "me@example.invalid", to: "team@example.invalid",
    subject: "Lunch", body: "Hello\n<team>" };
  const display = (ref: string, allowed: boolean, body = mail.body) => act(async () => render(h(PersonalReader, {
    profile: {
      dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "UTC", sources: [],
      ...(ref ? { proposal: { ref, allowed, kind: "google" as const, change: { ...mail, body } } } :
        { receipt: { kind: "mail" as const, state: "unverified" as const, at: 123456789 } }),
    },
    chat: { turns: [] }, send: vi.fn(), clearChat: vi.fn(), act: action,
  }), root));
  try {
    await display("readonly", false);
    expect(root.textContent).toContain(mail.body);
    expect(button("Send email")).toBeUndefined();
    await display("draft", true);
    await click("Edit");
    const field = root.querySelector("dialog[open] textarea")!;
    await act(async () => {
      Object.assign(field, { value: "Updated" });
      field.dispatchEvent(new Event("input"));
    });
    await click("Update preview");
    expect(action).toHaveBeenCalledExactlyOnceWith("revise", "draft", JSON.stringify({
      to: mail.to, subject: mail.subject, body: "Updated",
    }));
    expect(button("Send email")?.disabled ?? true).toBe(true);
    await display("revised", true, "Updated");
    await click("Send email");
    expect(action).toHaveBeenLastCalledWith("confirm", "revised");
    await display("", false);
    expect(root.textContent).toContain("couldn’t verify");
    expect(button("Send email")).toBeUndefined();
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

it("distinguishes repeated local event times by offset without executing", async () => {
  const root = document.createElement("div");
  const action = vi.fn();
  const change = {
    kind: "event" as const, account: "me@example.invalid", calendar: "Work", event: "fixture-1", title: "Shift",
    from: "2026-10-25T00:15:00Z", until: "2026-10-25T00:30:00Z",
    start: "2026-10-25T01:15:00Z", end: "2026-10-25T01:30:00Z",
    startTimeZone: "America/New_York", endTimeZone: "Europe/Amsterdam", attendees: ["alex@example.invalid"], notification: "all" as const,
    conflicts: [{ title: "Busy", from: "2026-10-25T01:20:00Z", until: "2026-10-25T01:25:00Z" }],
  };
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "Europe/Amsterdam", sources: [],
        proposal: { ref: "move", allowed: true, kind: "google", change },
      },
      chat: { turns: [] }, send: vi.fn(), clearChat: vi.fn(), act: action,
    }), root));
    const review = root.querySelector(".google-review");
    for (const text of ["Work", "fixture-1", "GMT+02:00", "GMT+01:00", "America/New_York", "Europe/Amsterdam", "alex@example.invalid",
      "Google will notify all participants", "Conflicts · Busy", "Move event"]) {
      expect(review?.textContent).toContain(text);
    }
    expect(action).not.toHaveBeenCalled();
  } finally {
    act(() => render(null, root));
  }
});

it("offers readback of an uncertain Calendar move without offering another move", async () => {
  const host = document.createElement("div");
  const action = vi.fn(async () => {});
  const receipt = { kind: "event" as const, state: "unverified" as const, at: 123,
    move: { intent: "move-intent", account: "me@example.test", calendarId: "team", event: "event-1",
      start: "2027-03-28T03:30:00+02:00", end: "2027-03-28T04:00:00+02:00", version: "v1" } };
  try {
    await act(async () => render(h(GoogleReceipt, { receipt, timeZone: "UTC", act: action }), host));
    expect(host.textContent).toContain("Check your calendar before making another change");
    expect(host.textContent).not.toContain("Move event");
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(action).toHaveBeenCalledWith("reconcile", "move-intent");
  } finally { act(() => render(null, host)); }
});
