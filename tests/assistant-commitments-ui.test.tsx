// @vitest-environment happy-dom
/* global document, HTMLElement, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.tsx";
import type { Advisory } from "../src/assistant/service/memory/advisory.ts";
import type { MemoryControl } from "../src/ui/features/assistant/viewer/session.ts";

const root = document.createElement("main");
const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;
const open = { kind: "commitment", owner: "user", status: "open" } as const;
const row: Advisory = {
  id: "proposal-one", revision: 3, subject: "Prepare the nursery", account: "Household", status: "ready",
  request: "What do I need to do first?", nextStep: "Arrange to move the gym.", reason: "The room needs clearing.",
  proposal: {
    ref: "held-by-session", action: "save", subject: "Prepare the nursery", assertion: open,
    links: [{ kind: "requires", revision: 1 }, { kind: "supports", revision: 2 }],
  },
  evidence: [
    { subject: "Move the gym", revision: 1, learnedAt: 123, assertion: open, links: [] },
    { subject: "Delivery", revision: 2, learnedAt: 456, links: [],
      assertion: { kind: "fact", attribute: "Arrival", value: "Friday morning" } },
  ],
};
const show = (advisories: Advisory[], memory?: MemoryControl) => act(async () => {
  if (!root.isConnected) document.body.append(root);
  render(h(Reader, { snapshot: { health, items: [], advisories }, memory }), root);
});
const click = (selector: string) => act(async () => root.querySelector<HTMLElement>(selector)!.click());

afterEach(() => {
  render(null, root);
  root.remove();
  vi.useRealTimers();
});

it("links one brief to one decision with the two current sources and an explicit review", async () => {
  const control = vi.fn<MemoryControl>().mockResolvedValueOnce({ review: "one", expiresAt: Date.now() + 30000 })
    .mockResolvedValueOnce({ id: "proposal-one", status: "saved", revision: 4 });
  await show([row], control);
  expect(root.querySelector(".brief h1")?.textContent).toBe(row.subject);
  expect(root.querySelector(".brief .lead")?.textContent).toBe(row.nextStep);
  expect(root.querySelector(".count")?.textContent).toBe("1");
  expect(root.querySelector(".brief dialog")).toBeNull();
  await click(".brief-route button");
  expect(root.querySelectorAll(".memory-evidence li")).toHaveLength(2);
  expect(root.querySelector("article")?.textContent).toContain("Friday morning");
  expect(root.querySelector("article")?.textContent).toContain("Move the gym");
  expect(root.querySelector("article")?.textContent).not.toContain("held-by-session");
  await click(".memory-review > button");
  expect(control).toHaveBeenCalledExactlyOnceWith({ op: "preview", ref: "held-by-session" });
  const dialog = root.querySelector("dialog[open]");
  expect(dialog?.textContent).toContain("Household");
  expect(dialog?.textContent).toContain("Move the gym");
  expect(dialog?.textContent).toContain("Friday morning");
  expect(dialog?.textContent).toContain(row.nextStep);
  expect(dialog?.textContent).toContain(row.reason);
  expect(dialog?.textContent).not.toContain("Lock");
  await click("dialog .apply");
  expect(control).toHaveBeenLastCalledWith({ op: "confirm", review: "one" });
  expect(root.querySelector(".focused-task [role=status]")?.textContent).toContain("Saved");
  expect(root.querySelector(".memory-review")).toBeNull();
});

it("keeps an unconfirmed inference distinct from a saved plan in Chat and Inbox", async () => {
  const tentative: Advisory = {
    id: "maybe", status: "ready", revision: 1, subject: "Piano", account: "Studio",
    evidence: [{ subject: "Piano", revision: 1, learnedAt: 123, links: [],
      assertion: { kind: "tentative", speaker: "Sam", text: "Try the side door." } }],
  };
  await show([tentative]);
  expect(root.querySelector(".brief .lead")?.textContent).toContain("Unconfirmed");
  await click(".brief-route button");
  expect(root.querySelector("article .summary-label")?.textContent).toContain("Unconfirmed");
  expect(root.querySelector("article button")).toBeNull();
});

it("discards a late review when the source disappeared and never shows the old details", async () => {
  const pending = Promise.withResolvers<{ review: string; expiresAt: number }>();
  const control = vi.fn<MemoryControl>().mockReturnValueOnce(pending.promise).mockResolvedValue(null);
  await show([row], control);
  await click(".brief-route button");
  await click(".memory-review > button");
  await show([], control);
  await act(async () => pending.resolve({ review: "old", expiresAt: Date.now() + 30000 }));
  expect(control).toHaveBeenLastCalledWith({ op: "cancel", review: "old" });
  expect(root.querySelector("dialog")).toBeNull();
  expect(root.textContent).not.toContain("Move the gym");
  expect(root.textContent).toContain("withdrawn");
});

it.each(["nav button:first-child", "[aria-controls=schedule]"])("keeps a late preview off another surface via %s", async selector => {
  const pending = Promise.withResolvers<{ review: string; expiresAt: number }>();
  const control = vi.fn<MemoryControl>().mockReturnValueOnce(pending.promise).mockResolvedValue(null);
  await show([row], control);
  await click(".brief-route button");
  await click(".memory-review > button");
  await click(selector);
  await act(async () => pending.resolve({ review: "old", expiresAt: Date.now() + 30000 }));
  expect(root.querySelector("dialog[open]")).toBeNull();
  expect(control).toHaveBeenLastCalledWith({ op: "cancel", review: "old" });
});

it("expires an open confirmation, returns focus and avoids approving newer content", async () => {
  vi.useFakeTimers();
  const control = vi.fn<MemoryControl>().mockResolvedValue({ review: "once", expiresAt: Date.now() + 1000 });
  await show([row], control);
  await click(".brief-route button");
  const trigger = root.querySelector<HTMLElement>(".memory-review > button")!;
  trigger.focus();
  await click(".memory-review > button");
  expect(root.querySelector("dialog[open]")).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(root.querySelector("dialog[open]")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(root.textContent).toContain("Review expired");
  expect(control).toHaveBeenCalledOnce();
});

it("shows one clarification without proposing a change or naming either candidate", async () => {
  await show([{ status: "clarify", id: "ambiguous" }]);
  expect(root.querySelector(".brief h1")?.textContent).toBe("Which account did you mean?");
  expect(root.querySelectorAll(".queue li")).toHaveLength(1);
  await click(".brief-route button");
  expect(root.querySelector(".memory-review")).toBeNull();
  expect(root.querySelector("article")?.textContent).not.toContain("Household");
});

it("offers only active account labels and requests the held answer without re-entering the question", async () => {
  const control = vi.fn<MemoryControl>().mockResolvedValue({ status: "located", id: "resolved", revision: 1 });
  const sources = [{ label: "Household", ref: "one", state: "active" as const },
    { label: "Other", ref: "two", state: "paused" as const }];
  const display = (advisories: Advisory[]) => act(async () => {
    if (!root.isConnected) document.body.append(root);
    render(h(Reader, { snapshot: { health, items: [], advisories, sources }, memory: control }), root);
  });
  await display([{ id: "question", status: "clarify" }]);
  await click(".brief-route button");
  expect(root.querySelectorAll("article button")).toHaveLength(1);
  expect(root.querySelector("article button")?.textContent).toBe("Household");
  await click("article button");
  expect(control).toHaveBeenCalledExactlyOnceWith({ op: "clarify", question: "question", source: "one" });
  await display([{ status: "ready", id: "resolved", subject: "Alex", account: "Household", revision: 1, evidence: [] }]);
  expect(root.querySelector("article h1")?.textContent).toBe("Alex");
  expect(root.querySelector("article")?.textContent).not.toContain("Other");
});

it("keeps an invalid time out of the review and leaves a usable recovery message", async () => {
  const due = { from: 1, until: Number.MAX_SAFE_INTEGER };
  await show([{ ...row, proposal: { ...row.proposal!, due } }], vi.fn());
  await click(".brief-route button");
  expect(root.querySelector("article")?.textContent).toContain("Check the dates");
  expect(root.querySelector(".memory-review")).toBeNull();
  await show([{ ...row, proposal: { ...row.proposal!, due: { ...due, until: 90000 } } }], vi.fn());
  expect(root.querySelector(".memory-review")).toBeTruthy();
});

it("explains the retained replay marker and limits of Forget before confirmation", async () => {
  const control = vi.fn<MemoryControl>().mockResolvedValue({ review: "one", expiresAt: Date.now() + 30000 });
  const forget: Advisory = { ...row, proposal: { action: "forget", subject: row.subject!, ref: "forget", target: 2, links: [] } };
  await show([forget], control);
  await click(".brief-route button");
  await click(".memory-review > button");
  const description = root.querySelector("dialog[open]")?.textContent;
  expect(description).toContain("marker");
  expect(description).toContain("original");
  expect(description).toContain("entire message");
  expect(description).toContain("saved chat");
  expect(description).toContain("unsent drafts");
  expect(description).toContain("all Sam windows");
  expect(description).toContain("can’t undo");
  expect(control).toHaveBeenCalledOnce();
});

it("discusses the current decision in Chat and keeps a correction through navigation", async () => {
  const send = vi.fn(async () => {});
  const display = (advisories: Advisory[]) => act(async () => {
    if (!root.isConnected) document.body.append(root);
    render(h(Reader, { snapshot: { health, items: [], advisories, conversation: true }, send }), root);
  });
  await display([row]);
  await click(".brief-route button");
  expect(root.querySelector("article .discuss")?.textContent).toBe("Discuss");
  await click(".discuss");
  const box = root.querySelector<HTMLInputElement>('[aria-label="Message Sam"]')!;
  expect(document.activeElement).toBe(box);
  expect(root.querySelector(".context")?.textContent).toContain(row.subject);
  const text = "Please move it after lunch instead.";
  await act(async () => { box.value = text; box.dispatchEvent(new Event("input", { bubbles: true })); });
  await click('[aria-controls="schedule"]');
  await click('[aria-label="Close Schedule"]');
  await click('[aria-label="Inbox"]');
  await click("nav button:first-child");
  expect(box.value).toBe(text);
  await click(".send");
  expect(send).toHaveBeenCalledExactlyOnceWith({ text, topic: { id: row.id, revision: row.revision } });
  expect(box.value).toBe("");
  expect(root.querySelector(".context")).toBeNull();
});

it("keeps a private draft with the exact account and topic revision", async () => {
  const first = { ...row, id: "one", account: "Studio" };
  const second = { ...row, id: "two", account: "Household" };
  const send = vi.fn(async () => {});
  const display = (advisories: Advisory[]) => act(async () => {
    if (!root.isConnected) document.body.append(root);
    render(h(Reader, { snapshot: { health, items: [], advisories, conversation: true }, send }), root);
  });
  const discuss = async (position: number) => {
    await click('[aria-label="Inbox"]');
    if (root.querySelector(".back")) await click(".back");
    await click(".queue li:nth-child(" + position + ") button");
    await click("article .discuss");
  };
  await display([second, first]);
  await discuss(1);
  const box = root.querySelector<HTMLInputElement>('[aria-label="Message Sam"]')!;
  await act(async () => { box.value = "private"; box.dispatchEvent(new Event("input", { bubbles: true })); });
  await discuss(2);
  expect(box.value).toBe("");
  expect(root.querySelector(".context")?.textContent).toContain("Household");
  await discuss(1);
  expect(box.value).toBe("private");
  expect(root.querySelector(".context")?.textContent).toContain("Studio");
  await display([second, { ...first, revision: 4 }]);
  expect(box.value).toBe("");
  expect(root.querySelector(".context")).toBeNull();
  expect(send).not.toHaveBeenCalled();
});
