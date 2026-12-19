// @vitest-environment happy-dom
/* global document, HTMLElement, DOMRect */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.tsx";
import type { ViewerSnapshot } from "../src/assistant/service/protocol.ts";
import type { CheckControl, MemoryControl, ReportNotice } from "../src/ui/features/assistant/viewer/session.ts";
import { NoticeLink } from "../src/ui/features/assistant/viewer/notice-link.tsx";

const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;
const from = Date.UTC(2027, 0, 4, 9);
const until = from + 600000;
const root = document.createElement("main");
const show = (snapshot: ViewerSnapshot, memory?: MemoryControl) => act(async () => {
  if (!root.isConnected) document.body.append(root);
  render(h(Reader, { snapshot, ...(memory && { memory }) }), root);
});
const click = (selector: string) => act(async () => root.querySelector<HTMLElement>(selector)!.click());
afterEach(() => {
  render(null, root);
  root.remove();
  vi.restoreAllMocks();
});

it("keeps missed and uncertain windows in the protected Inbox without calling a receipt a display", async () => {
  const item = { id: "n", revision: 1, ref: "held", from, until };
  await show({ health, items: [], notices: [
    { ...item, state: "expired" }, { ...item, id: "other", state: "uncertain", receivedAt: from, permission: "denied" },
  ] });
  await click("nav button:nth-child(2)");
  const list = root.querySelector(".notice-log")!;
  expect(list?.textContent).toContain("Missed");
  expect(list.textContent).toContain("Display unconfirmed");
  expect(list.textContent).toContain("Browser notifications blocked");
  expect(list.textContent).not.toContain("Shown");
  expect(root.querySelector(".notice-link")).toBeNull();
});

it("shows the requested time and channel before confirming a reminder", async () => {
  const memory = vi.fn<MemoryControl>().mockResolvedValueOnce({ review: "grant", expiresAt: Date.now() + 30000 })
    .mockResolvedValueOnce({ id: "r", revision: 1, status: "saved" });
  await show({ health, items: [], advisories: [{ id: "r", revision: 0, account: "Studio", status: "ready",
    request: "Remind me before collection closes.", subject: "Collect the parcel", nextStep: "Bring the code.",
    proposal: { action: "save", ref: "held", subject: "Collect the parcel", links: [], due: { from, until },
      assertion: { kind: "commitment", owner: "user", status: "open" }, followUp: { kind: "reminder" } } }] }, memory);
  await click("nav button:nth-child(2)");
  await click(".queue button");
  expect(root.querySelector(".memory-review > button")?.textContent).toBe("Review reminder");
  await click(".memory-review > button");
  const dialog = root.querySelector("dialog")!;
  expect(dialog.textContent).toContain("10:00");
  expect(dialog.textContent).toContain("10:10");
  expect(dialog.textContent).toContain("unlocked");
  expect(dialog.textContent).toContain("Set reminder");
  expect(memory).toHaveBeenCalledTimes(1);
  await click("dialog .source-actions button:nth-child(2)");
  expect(memory).toHaveBeenLastCalledWith({ op: "confirm", review: "grant" });
  expect(root.textContent).toContain("Reminder saved");
});

it("offers an explicit way to keep an upcoming reminder when reviewing cancellation", async () => {
  const checks = vi.fn<CheckControl>().mockResolvedValue({ review: "preview", expiresAt: Date.now() + 30000 });
  document.body.append(root);
  const notices = [{ id: "n", revision: 1, ref: "held", manage: "edit", from, until,
    title: "Pickup", account: "Studio", state: "queued" as const }];
  await act(async () => { render(h(Reader, { snapshot: { health, items: [], notices }, checks }), root); });
  await click("button[aria-controls=schedule]");
  await click("aside .check-actions > button");
  await click("aside dialog .source-choices button");
  expect(root.querySelector("dialog[open] [data-autofocus]")?.textContent).toBe("Keep reminder");
  expect(root.querySelector("dialog[open] .apply")?.textContent).toBe("Cancel reminder");
  await click("dialog[open] [data-autofocus]");
  expect(checks).toHaveBeenLastCalledWith({ op: "cancel", review: "preview" });
});

function due(ref: string, state: "queued" | "presented" = "queued") {
  return { id: ref, revision: 1, ref, from, until, state };
}

function screen(top: number) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, top, 300, 44));
  vi.spyOn(HTMLElement.prototype, "checkVisibility").mockReturnValue(true);
  vi.spyOn(document, "elementFromPoint").mockImplementation(() => root.querySelector(".notice-link"));
  const report = vi.fn<ReportNotice>().mockResolvedValue({ validFor: 15000 });
  document.body.append(root);
  const update = (notices: ReturnType<typeof due>[]) => act(async () => {
    const items = notices.map(({ id }) => ({ id, revision: 1, note: id, text: id, followUp: {
      ref: id, kind: "reminder" as const, dueAt: from, until, account: "Studio",
    } }));
    render(h(NoticeLink, { report, open: vi.fn(), snapshot: { health, items, notices } }), root);
  });
  return { report, update };
}

it("gives a newer reminder a turn without waiting for an earlier click", async () => {
  const { update, report } = screen(10);
  await update([due("earlier")]);
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith("earlier", "present"));
  await update([due("earlier", "presented"), due("later")]);
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith("later", "present"));
  expect(root.querySelectorAll(".notice-link")).toHaveLength(1);
  expect(report.mock.calls.filter(([,step]) => step === "present")).toHaveLength(2);
});

it("declines presentation credit outside the visible viewport", async () => {
  const { update, report } = screen(10000);
  await update([due("clipped")]);
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith("clipped", "receive"));
  await vi.waitFor(() => expect(HTMLElement.prototype.checkVisibility).toHaveBeenCalled());
  expect(report).not.toHaveBeenCalledWith("clipped", "present");
  expect(root.querySelector(".notice-link")).toBeNull();
});
