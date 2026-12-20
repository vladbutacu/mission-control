// @vitest-environment happy-dom
/* global document, HTMLElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.tsx";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";
import type { CheckControl } from "../src/ui/features/assistant/viewer/session.ts";

const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;
const schedule = { account: "Studio", state: "active", minutes: 1440, nextAt: 123,
  expiresAt: 456, lastAt: null, waiting: false, examined: 1, ref: "held-schedule" } as const;
const item = {
  id: "check", revision: 1, text: "Agreed date", title: "Check progress", note: "Ask for an update",
  followUp: { account: "Studio", dueAt: 123, until: 456, ref: "held-decision", kind: "checkpoint" as const },
};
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

it("links the briefing to one Inbox decision and keeps cadence controls in Schedule", async () => {
  const checks = vi.fn<CheckControl>().mockResolvedValueOnce({ review: "preview", expiresAt: Date.now() + 30000 })
    .mockResolvedValue(null);
  await show({ health, items: [item], reviews: [schedule] }, checks);
  expect(root.querySelector(".brief h1")?.textContent).toBe(item.title);
  expect(root.querySelector(".brief .check-status")?.textContent).toContain("Every 24 hours");
  expect(root.querySelector(".brief .check-actions")).toBeNull();
  expect(root.querySelector(".count")?.textContent).toBe("1");
  await click(".brief-route button");
  await click("article .check-actions > button");
  await click("article dialog .source-choices button");
  expect(checks).toHaveBeenCalledExactlyOnceWith({ op: "preview", ref: "held-decision", action: "handled" });
  expect(root.querySelector("dialog[open]")?.textContent).toContain("Check progress");
  await click("article dialog .apply");
  expect(checks).toHaveBeenLastCalledWith({ op: "confirm", review: "preview" });
  await click("button[aria-controls=schedule]");
  expect(root.querySelector("aside .check-status")?.textContent).toContain("Every 24 hours");
});

it("keeps the original message with the agreed check and distinguishes a paused grant expiry", async () => {
  const at = Date.UTC(2027, 2, 28, 0, 30);
  const message = { id: "original", revision: 1, title: "Estimate", text: "On Sunday", note: "Original offer",
    provenance: { resource: "mailbox" as const, reference: "opaque", observed: new Date(at).toISOString(),
      revision: "4", received: new Date(at - 60000).toISOString() } };
  const followUp = { ...item.followUp, kind: "promise" as const, dueAt: at, through: new Date(at).toISOString(),
    reference: "opaque", sourceRevision: "4" };
  await show({ health, items: [{ ...item, followUp }, message], reviews: [{ ...schedule, state: "paused" }] }, vi.fn());
  await click(".brief-route button");
  expect(root.querySelector("article")?.textContent).not.toContain("Reply expected");
  await click(".check-link");
  expect(root.querySelector("article h1")?.textContent).toBe(item.title);
  expect(root.querySelector("article")?.textContent).toContain(message.text);
  await click(".check-link");
  expect(root.querySelector("article")?.textContent).not.toContain(message.text);
  await click("button[aria-controls=schedule]");
  expect(root.querySelector("aside")?.textContent).toContain("Permission expires");
});

it("warns before removing a scheduled commitment across windows", async () => {
  const checks = vi.fn<CheckControl>().mockResolvedValue({ review: "preview", expiresAt: Date.now() + 30000 });
  await show({ health, items: [item], reviews: [schedule] }, checks);
  await click(".brief-route button");
  await click("article .check-actions > button");
  const button = Array.from(root.querySelectorAll<HTMLElement>(".source-choices button"))
    .find(node => node.textContent === "Forget commitment")!;
  await act(async () => button.click());
  expect(checks).toHaveBeenCalledExactlyOnceWith({ op: "preview", ref: "held-decision", action: "forget" });
  const dialog = root.querySelector("dialog[open]");
  expect(dialog?.textContent).toContain("entire message");
  expect(dialog?.textContent).toContain("unsent drafts");
  expect(dialog?.textContent).toContain("all Sam windows");
  expect(dialog?.textContent).toContain("can’t undo");
});
