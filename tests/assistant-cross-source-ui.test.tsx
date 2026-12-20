// @vitest-environment happy-dom
/* global document, HTMLElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.tsx";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";
import type { CheckControl } from "../src/ui/features/assistant/viewer/session.ts";

const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;
const item = {
  id: "proposal", revision: 1, title: "Check availability", text: "Ask for an earlier slot.",
  note: "The studio is closing early.",
  decision: { account: "Studio", ref: "held-proposal", priority: "routine", expiresAt: Date.now() + 3600000,
    mail: { revision: "4", excerpt: "We close early." }, event: { revision: "5", resource: "primary",
      title: "Pickup", start: "2027-01-11T13:00:00.000Z", end: "2027-01-11T14:00:00.000Z",
      timeZone: "Europe/Amsterdam", allDay: false },
    draft: { recipient: "orders@example.invalid", body: "Can I collect before lunch?" } },
} as const;
const root = document.createElement("main");
const show = (snapshot: ViewerSnapshot, checks: CheckControl) => act(async () => {
  if (!root.isConnected) document.body.append(root);
  render(h(Reader, { snapshot, checks }), root);
});
const click = (selector: string) => act(async () => root.querySelector<HTMLElement>(selector)!.click());
afterEach(() => {
  render(null, root);
  root.remove();
});

it("links to an editable private proposal with both current sources, without exposing rating controls in Chat", async () => {
  const checks = vi.fn<CheckControl>().mockResolvedValueOnce({ review: "preview", expiresAt: Date.now() + 30000 })
    .mockResolvedValue(null);
  await show({ health, items: [item] }, checks);
  expect(root.querySelector(".brief h1")?.textContent).toBe(item.title);
  expect(root.querySelector(".brief")?.textContent).not.toContain("Would approve");
  await click(".brief-route button");
  const article = root.querySelector("article")!;
  expect(article.textContent).toContain(item.decision.draft.recipient);
  expect(article.textContent).toContain(item.decision.draft.body);
  expect(article.textContent).toContain(item.decision.event.title);
  expect(article.textContent).toContain(item.decision.mail.excerpt);
  expect(article.querySelector(".edit-row-btn")).not.toBeNull();
  await click("article .check-actions > button");
  await click("dialog .source-choices button");
  expect(checks).toHaveBeenCalledExactlyOnceWith({ op: "preview", action: "rate", ref: item.decision.ref });
  expect(root.querySelector("dialog[open]")?.textContent).toContain("Nothing will be sent");
  expect(root.querySelector("dialog[open]")?.textContent).not.toContain("Lock");
  await click("dialog .apply");
  expect(checks).toHaveBeenLastCalledWith({ op: "confirm", review: "preview" });
});

it("falls back to known sources for an untrusted layout and retains the preview when it is safe", async () => {
  const decision = { ...item.decision, layout: "https://example.invalid",
    move: { start: "2027-01-11T09:00:00.000Z", end: "2027-01-11T10:00:00.000Z" } };
  await show({ health, items: [{ ...item, decision }] }, vi.fn());
  await click(".brief-route button");
  expect(root.querySelector(".decision-sources .fallback")?.textContent).toContain(item.decision.event.title);
  expect(root.querySelector("article a")).toBeNull();
  expect(root.querySelector("article")?.textContent).not.toContain("https://");
  expect([...root.querySelectorAll(".decision-move time")].map(node => node.getAttribute("datetime")))
    .toEqual([item.decision.event.start, decision.move.start]);
  await show({ health, items: [], history: [{ id: item.id, revision: 1, state: "withdrawn", at: Date.now(),
    reason: "Event cancelled" }] }, vi.fn());
  expect(root.textContent).not.toContain(item.decision.draft.recipient);
  expect(root.querySelector(".focused-task")?.textContent).toContain("Event cancelled");
});

it("uses the bound evidence catalog and strips the body on lock or withdrawal during editing", async () => {
  const layout = JSON.stringify({ version: "1.0", createSurface: { surfaceId: "answer1", catalogId: "urn:mission-control:sam:1",
    components: [{ id: "root", component: "Column", children: ["events"] },
      { id: "events", component: "Timeline", refs: ["r0", "r1"] }] } });
  const control = vi.fn<CheckControl>();
  await show({ health, items: [{ ...item, decision: { ...item.decision, layout } }] }, control);
  await click(".brief-route button");
  expect(root.querySelectorAll("ol[data-view=timeline] li")).toHaveLength(2);
  await click(".draft-edit .edit-row-btn");
  expect(root.querySelector("textarea")?.value).toBe(item.decision.draft.body);
  await show({ health, items: [] }, control);
  expect(root.querySelector("textarea,dialog[open]")).toBeNull();
  expect(root.textContent).not.toContain(item.decision.draft.body);
  expect(control).not.toHaveBeenCalled();
});

it("shows the reviewed commitment window and distinguishes a source update from Sam changing the calendar", async () => {
  const due = { from: Date.UTC(2027, 0, 7, 14), until: Date.UTC(2027, 0, 7, 15) };
  const decision = { ...item.decision, commitment: { revision: 3, subject: "Present the portfolio", due } };
  const control = vi.fn<CheckControl>();
  await show({ health, items: [{ ...item, decision }] }, control);
  await click(".brief-route button");
  expect([...root.querySelectorAll(".decision-sources time")].map(node => node.getAttribute("datetime")))
    .toContain(new Date(due.from).toISOString());
  await show({ health, items: [], history: [{ id: item.id, revision: 1, state: "withdrawn", at: Date.now(),
    reason: "Event changed" }] }, control);
  const info = root.querySelector(".focused-task")?.textContent;
  expect(info).toContain("Sam made no calendar changes");
  expect(info).toContain("No rating was saved");
  expect(root.textContent).not.toContain("Present the portfolio");
});

it("retains a typed draft through an unchanged poll but requires a fresh confirmation", async () => {
  const draft = "Would 11:30 work?";
  const control = vi.fn<CheckControl>().mockResolvedValueOnce({
    review: "before", expiresAt: Date.now() + 30_000, body: draft,
  });
  const scene = (ref: string) => show({ health, items: [{ ...item, decision: { ...item.decision, ref } }] }, control);
  await scene("first");
  await click(".brief-route button");
  await click(".draft-edit .edit-row-btn");
  const input = root.querySelector("textarea")!;
  await act(async () => {
    input.value = draft;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await scene("second");
  expect(root.querySelector("textarea")?.value).toBe(draft);
  await click(".draft-edit dialog .apply");
  expect(control).toHaveBeenCalledExactlyOnceWith({ op: "preview", action: "edit", body: draft, ref: "second" });
  expect(root.querySelector("dialog[open] .apply")?.textContent).toBe("Save draft");
  await scene("third");
  expect(root.querySelector("textarea")?.value).toBe(draft);
  expect(root.querySelector("dialog[open] .apply")?.textContent).toBe("Review draft");
  expect(root.querySelector("dialog[open] [role=alert]")).not.toBeNull();
  expect(control).toHaveBeenCalledTimes(1);
});

it("identifies each rated suggestion when the worker supplies retained labels", async () => {
  const history = ["Print collection", "Prepare talk"].map((title, index) => ({
    id: String(index), title, revision: 1, state: "rated" as const, reason: "Rated", at: Date.now(),
  }));
  await show({ health, items: [], history }, vi.fn());
  await click("nav button:nth-child(2)");
  expect([...root.querySelectorAll(".activity-log li")].map(node => node.textContent)).toEqual([
    expect.stringContaining(history[0]!.title), expect.stringContaining(history[1]!.title),
  ]);
});
