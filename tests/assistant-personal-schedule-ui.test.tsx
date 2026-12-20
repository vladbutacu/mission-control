// @vitest-environment happy-dom
/* global document, HTMLInputElement, HTMLSelectElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { ProposalReview } from "../src/ui/features/assistant/viewer/personal-memory.tsx";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.tsx";

it("reviews a zoned reminder, shows delivery status and groups current briefing items once", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const action = vi.fn();
  const click = (name: string) => act(async () => {
    const button = [...root.querySelectorAll("button")].find(row => row.textContent?.includes(name));
    expect(button, name).toBeDefined();
    button!.click();
  });
  const due = Date.UTC(2026, 11, 17, 22, 30);
  const source = { provider: "Gmail" as const, account: "fixture@example.invalid" };
  try {
    await act(async () => render(h(PersonalReader, {
      profile: {
        dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "Europe/Amsterdam", sources: [],
        proposal: { ref: "pending", kind: "reminder", text: "Call Alex", due, quiet: true },
        reminders: [{ ref: "saved", text: "Lunch", due, state: "scheduled" },
          { ref: "late", text: "Travel", due: due - 60000, state: "missed" },
          { ref: "desktop", text: "Pickup", due: due - 90000, state: "handed-off", late: true }],
        briefing: { at: due, refs: ["two", "two", "withdrawn"] },
        inbox: ["one", "two"].map(ref => ({ ref, source, title: ref, detail: "Review", at: due })),
      },
      chat: { turns: [] }, send: vi.fn(), clearChat: vi.fn(), act: action,
    }), root));
    const review = root.querySelector(".proposal-review");
    expect(review?.textContent).toContain("Europe/Amsterdam");
    expect(review?.textContent).toMatch(/quiet hours/i);
    await click("Set reminder");
    expect(action).toHaveBeenCalledWith("confirm", "pending");
    await click("Schedule");
    expect(root.querySelector(".personal-schedule")?.textContent).toContain("Missed");
    expect(root.querySelector(".personal-schedule")?.textContent).toContain("Sent to macOS late");
    await act(async () => root.querySelector("article summary")!.click());
    await click("Cancel reminder");
    expect(action).toHaveBeenCalledWith("remove-reminder", "saved", "1");
    await click("Inbox");
    expect(root.querySelector(".count")?.textContent).toBe("2");
    expect(root.querySelector(".personal-inbox h2")?.textContent).toContain("Morning briefing");
    expect([...root.querySelectorAll(".advice-row b")].map(node => node.textContent)).toEqual(["two", "one"]);
  } finally {
    act(() => render(null, root));
    root.remove();
  }
});

async function editor(due = Date.UTC(2040, 0, 4, 17, 15, 23)) {
  const root = document.createElement("main");
  document.body.append(root);
  const action = vi.fn().mockResolvedValue(undefined);
  const row = { ref: "one", text: "Call Alex", due, state: "scheduled" as const, revision: 3, timeZone: "America/New_York" };
  const display = (revision: number, other?: string) => act(async () => render(h(PersonalReader, {
    profile: {
      dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
      context: "one", name: "Sam", timeZone: "Asia/Tokyo", sources: [],
      reminders: [{ ...row, revision }, ...(other ? [{ ...row, text: other, ref: "two" }] : [])],
    },
    chat: { turns: [] }, send: vi.fn(), clearChat: vi.fn(), act: action,
  }), root));
  const click = (name: string) => act(async () => {
    const button = Array.from(root.querySelectorAll("button")).find(b => (b.getAttribute("aria-label") ?? b.textContent) === name);
    expect(button, name).toBeTruthy();
    button!.click();
  });
  const field = (name: string) => root.querySelector<HTMLInputElement | HTMLSelectElement>("#reminder-" + name)!;
  const type = (name: string, value: string) => act(async () => {
    const input = field(name);
    input.value = value;
    input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input"));
  });
  await display(3);
  await click("Schedule");
  await click("Edit reminder");
  return { root, display, click, field, type, due, action, close: () => { act(() => render(null, root)); root.remove(); } };
}

it("prefills local fields and keeps the original instant and revision when editing only the title", async () => {
  const { root, click, field, type, due, action, close } = await editor();
  try {
    expect(field("title").value).toBe("Call Alex");
    expect(field("date").value).toBe("2040-01-04");
    expect(field("time").value).toBe("12:15");
    expect(field("zone").value).toBe("America/New_York");
    expect(root.querySelector("dialog[open]")?.textContent).toContain("Asia/Tokyo");
    await click("Cancel");
    expect(action).not.toHaveBeenCalled();
    await click("Edit reminder");
    await type("title", "Call Bea");
    await click("Save");
    expect(action).toHaveBeenCalledWith("edit-reminder", "one", {
      revision: 3, text: "Call Bea", date: "2040-01-04", time: "12:15", timeZone: "America/New_York", due,
    });
  } finally { close(); }
});

it("rejects skipped or past times and requires a specific occurrence of a repeated hour", async () => {
  const { root, click, field, type, action, close } = await editor();
  try {
    await type("date", "2040-03-11");
    await type("time", "02:30");
    await click("Save");
    expect(field("time").getAttribute("aria-invalid")).toBe("true");
    await type("date", "2000-01-01");
    await click("Save");
    expect(field("date").getAttribute("aria-invalid")).toBe("true");
    await type("date", "2040-11-04");
    await type("time", "01:30");
    await click("Save");
    expect(action).not.toHaveBeenCalled();
    expect(field("occurrence").textContent).toContain("UTC-05:00");
    await type("occurrence", String(Date.UTC(2040, 10, 4, 6, 30)));
    expect(root.querySelector("dialog[open]")?.textContent).not.toContain("quiet hours");
    await click("Save");
    expect(action).toHaveBeenCalledWith("edit-reminder", "one", expect.objectContaining({ due: Date.UTC(2040, 10, 4, 6, 30) }));
  } finally { close(); }
});

it("identifies a numeric offset and a duplicate title at the same instant beside the affected field", async () => {
  const { click, field, type, display, action, close } = await editor();
  try {
    await type("zone", "+00:00");
    await click("Save");
    expect(field("zone").getAttribute("aria-invalid")).toBe("true");
    await type("zone", "America/New_York");
    await display(3, "Already scheduled");
    await type("title", "Already scheduled");
    await click("Save");
    expect(field("title").getAttribute("aria-invalid")).toBe("true");
    expect(field("title").value).toBe("Already scheduled");
    expect(action).not.toHaveBeenCalled();
    await type("title", "Different title");
    await click("Save");
    expect(action).toHaveBeenCalledTimes(1);
  } finally { close(); }
});

it("retains a failed edit and blocks a stale retry when another window has updated the reminder", async () => {
  const { root, display, click, field, type, action, close } = await editor();
  try {
    await type("zone", "Invalid/Zone");
    await click("Save");
    expect(field("zone").getAttribute("aria-invalid")).toBe("true");
    expect(action).not.toHaveBeenCalled();
    await type("zone", "UTC");
    await type("title", "Updated");
    action.mockRejectedValueOnce(Error("offline"));
    await click("Save");
    await vi.waitFor(() => expect(root.querySelector("dialog[open] [role=alert]")).toBeTruthy());
    expect(field("title").value).toBe("Updated");
    await display(4);
    expect(root.querySelector("dialog[open] button[type=submit]")).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  } finally { close(); }
});

it("preselects the later occurrence but permits changing only the offset", async () => {
  const { field, type, click, action, close } = await editor(Date.UTC(2040, 10, 4, 6, 30, 42));
  try {
    expect(field("occurrence").value).toBe(String(Date.UTC(2040, 10, 4, 6, 30)));
    await type("occurrence", String(Date.UTC(2040, 10, 4, 5, 30)));
    await click("Save");
    expect(action).toHaveBeenCalledWith("edit-reminder", "one", expect.objectContaining({ due: Date.UTC(2040, 10, 4, 5, 30) }));
  } finally { close(); }
});

it("closes the cancellation menu when an updated revision arrives", async () => {
  const { root, display, click, action, close } = await editor();
  try {
    await click("Cancel");
    await act(async () => root.querySelector("article summary")!.click());
    expect(root.querySelector("article details")?.open).toBe(true);
    await display(4);
    expect(root.querySelector("article details")?.open).toBe(false);
    expect(action).not.toHaveBeenCalled();
  } finally { close(); }
});

it("shows the reminder channel provided by the service", async () => {
  const root = document.createElement("div");
  const reminder = { kind: "reminder" as const, ref: "one", text: "Check in", due: Date.now(), quiet: false };
  try {
    for (const desktop of [true, false]) {
      await act(async () => render(h(ProposalReview, {
        proposal: { ...reminder, desktop }, timeZone: "UTC", act: vi.fn(),
      }), root));
      expect(root.textContent?.includes("macOS")).toBe(desktop);
    }
  } finally { render(null, root); }
});
