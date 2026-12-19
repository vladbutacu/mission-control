// @vitest-environment happy-dom
/* global document, HTMLElement, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.tsx";
import type { RecordControl, ReaderSnapshot } from "../src/ui/features/assistant/viewer/session.ts";
import type { RecordPage } from "../src/assistant/service/memory/records.ts";

const root = document.createElement("main");
const snapshot: ReaderSnapshot = {
  health: { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" },
  items: [], sources: [{ ref: "opaque", label: "1 · Workshop", state: "active" }],
};
const page: RecordPage = {
  kind: "page", account: "Workshop", revision: 4, validFor: 300000, history: 0, saved: 1,
  rows: [{ subject: "Delivery", revision: 3, assertion: { kind: "fact", attribute: "Day", value: "Friday" },
    from: 100, learnedAt: 200, corrected: true, saved: true, links: [], linkCount: 0, origins: ["mailbox"] }],
};
const show = (records: RecordControl, state = snapshot) => act(async () => {
  document.body.append(root);
  render(h(Reader, { snapshot: state, records }), root);
});
const click = (name: string) => act(async () => {
  const button = [...root.querySelectorAll<HTMLElement>("button")].find(el => el.textContent === name);
  expect(button, name).toBeDefined();
  button!.click();
});

afterEach(() => {
  render(null, root);
  root.remove();
  vi.useRealTimers();
});

it("opens scoped memory from Chat with provenance", async () => {
  const records = vi.fn<RecordControl>().mockResolvedValue(page);
  await show(records);
  await click("Memory");
  expect(records).toHaveBeenCalledExactlyOnceWith({ op: "list", source: "opaque" });
  const dialog = root.querySelector("dialog[open]");
  expect(dialog?.textContent).toContain("Friday");
  expect(dialog?.textContent).toContain("Gmail");
  expect(dialog?.textContent).toContain("Corrected");
  expect(dialog?.textContent).toContain("Forget");
  expect(dialog?.querySelector(".source-nav")).toBeNull();
  expect([...root.querySelectorAll("button")].map(button => button.textContent)).not.toContain("Lock");
});

const impact = { details: 1, reminders: 2, checks: 3, history: 0, kept: 4, sources: 1 };
const review = () => ({ kind: "preview", account: "Workshop", revision: 4, review: "review", action: "forget",
  expiresAt: Date.now() + 30000, target: page.rows[0]!, impact } as const);

it("chooses an opaque account and cancels the exact review on dismissal", async () => {
  const records = vi.fn<RecordControl>().mockResolvedValueOnce(page).mockResolvedValueOnce(review()).mockResolvedValue(null);
  await show(records, { ...snapshot, sources: [...snapshot.sources!, { ref: "other", label: "2 · Workshop", state: "active" }] });
  await click("Memory");
  expect(records).not.toHaveBeenCalled();
  await click("2 · Workshop");
  await click("Forget");
  expect(records).toHaveBeenLastCalledWith({ op: "preview", source: "other", revision: 4, edit: { action: "forget", target: 3 } });
  expect(root.textContent).toContain("2 reminders");
  expect(root.textContent).toContain("3 checks");
  await click("Cancel");
  expect(records).toHaveBeenLastCalledWith({ op: "cancel", review: "review" });
});

it("discards expired quotes before a refresh resolves", async () => {
  vi.useFakeTimers();
  const records = vi.fn<RecordControl>().mockResolvedValueOnce({ ...page, history: 1, validFor: 500,
    rows: [{ ...page.rows[0]!, saved: false, assertion: { kind: "quote", speaker: "user", text: "Evening walk" },
      expiresAt: Date.now() + 500 }] }).mockReturnValue(new Promise(() => {}));
  await show(records);
  await click("Memory");
  expect(root.textContent).toContain("Evening walk");
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(root.textContent).not.toContain("Evening walk");
  expect(records).toHaveBeenCalledTimes(2);
});

it.each([{ account: "Another" }, { revision: 2 }, { expiresAt: 1 }, { impact: { ...impact, checks: -1 } }])(
  "rejects a mismatched review %j", async invalid => {
    const records = vi.fn<RecordControl>().mockResolvedValueOnce(page).mockResolvedValueOnce({ ...review(), ...invalid }).mockResolvedValue(null);
    await show(records);
    await click("Memory");
    await click("Forget");
    expect(root.textContent).not.toContain("Forget permanently");
    expect(root.querySelector("[role=alert]")).toBeTruthy();
  });

it("expires the review before a stale confirmation", async () => {
  vi.useFakeTimers();
  const records = vi.fn<RecordControl>().mockResolvedValueOnce(page).mockResolvedValueOnce(review()).mockResolvedValue(null);
  await show(records);
  await click("Memory");
  await click("Forget");
  expect(root.textContent).toContain("Forget permanently");
  await act(async () => vi.advanceTimersByTimeAsync(30001));
  expect(root.textContent).not.toContain("Forget permanently");
  expect(records).toHaveBeenLastCalledWith({ op: "cancel", review: "review" });
});

async function correct() {
  await click("Memory");
  await act(async () => root.querySelector<HTMLElement>(".records .edit-row-btn")!.click());
  await act(async () => {
    const input = root.querySelector<HTMLInputElement>("#record-value")!;
    input.value = "Monday";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("restores an unsubmitted correction only after revalidating its source and target", async () => {
  const next = Promise.withResolvers<RecordPage>();
  const records = vi.fn<RecordControl>().mockResolvedValueOnce(page).mockReturnValueOnce(next.promise)
    .mockResolvedValue({ ...page, revision: 6, rows: [{ ...page.rows[0]!, revision: 6 }] });
  await show(records);
  await correct();
  await show(records, { ...snapshot });
  expect(root.querySelector("#record-value")).toBeNull();
  await act(async () => next.resolve({ ...page, revision: 5 }));
  expect(root.querySelector<HTMLInputElement>("#record-value")?.value).toBe("Monday");
  await show(records, { ...snapshot });
  expect(root.querySelector("#record-value")).toBeNull();
});

it("keeps a correction through tab switching but never restores a stale review", async () => {
  const records = vi.fn<RecordControl>().mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...review(), action: "correct", value: "Monday" }).mockResolvedValue(page);
  await show(records);
  await correct();
  await click("Review correction");
  expect(records).toHaveBeenLastCalledWith({ op: "preview", source: "opaque", revision: 4,
    edit: { action: "correct", target: 3, value: "Monday" } });
  expect(root.textContent).toContain("Save correction");
  expect(root.textContent).toContain("Friday");
  expect(root.textContent).toContain("Monday");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(records).toHaveBeenLastCalledWith({ op: "cancel", review: "review" });
  expect(root.textContent).not.toContain("Friday");
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(root.querySelector<HTMLInputElement>("#record-value")?.value).toBe("Monday");
  expect(root.textContent).not.toContain("Save correction");
  await show(records, { ...snapshot, clearing: true });
  await show(records);
  expect(root.querySelector("#record-value")).toBeNull();
});

it("keeps removal explicit and refuses to report success on a stale tab", async () => {
  const records = vi.fn<RecordControl>().mockResolvedValueOnce(page).mockResolvedValueOnce(review())
    .mockRejectedValueOnce(Error("conflict")).mockResolvedValue({ ...page, rows: [] });
  await show(records);
  await click("Memory");
  await click("Forget");
  expect(document.activeElement?.textContent).toBe("Cancel");
  await click("Forget permanently");
  expect(records).toHaveBeenLastCalledWith({ op: "confirm", review: "review" });
  expect(root.textContent).not.toContain("Friday");
  expect(root.querySelector("[role=alert]")).toBeTruthy();
  await click("Reload memory");
  expect(root.textContent).toContain("No current details");
});

it("distinguishes clearing history from forgetting a saved record", async () => {
  const records = vi.fn<RecordControl>().mockResolvedValueOnce({ ...page, history: 3 }).mockResolvedValueOnce({
    kind: "preview", revision: 4, account: "Workshop", action: "clear", review: "history", expiresAt: Date.now() + 30000,
    impact: { ...impact, history: 3, details: 0, kept: 1, sources: 0 },
  }).mockResolvedValueOnce({ kind: "receipt", action: "clear", revision: 5 });
  await show(records);
  await click("Memory");
  const buttons = [...root.querySelectorAll(".records dialog button")].map(el => el.textContent);
  expect(buttons.indexOf("Clear history")).toBeGreaterThan(buttons.indexOf("Forget"));
  expect(buttons).not.toContain("Latest");
  await click("Clear history");
  expect(root.textContent).toContain("3 conversation excerpts");
  expect(root.textContent).toContain("Independent saved items kept · 1");
  expect(root.textContent).toContain("drafts and searches in all Sam windows");
  await click("Clear permanently");
  expect(records).toHaveBeenLastCalledWith({ op: "confirm", review: "history" });
  expect(root.textContent).not.toContain("Friday");
});

it.each(["Stop tracking", "Forget commitment"])("shows affected work for %s in Inbox", async action => {
  const checks = vi.fn().mockResolvedValue({ review: "preview", expiresAt: Date.now() + 30000, impact });
  const item = { id: "check", revision: 1, title: "Delivery", text: "Agreed date", note: "Check progress",
    followUp: { account: "Workshop", dueAt: 123, until: 456, ref: "held", kind: "checkpoint" as const } };
  await act(async () => {
    document.body.append(root);
    render(h(Reader, { snapshot: { ...snapshot, items: [item] }, checks }), root);
  });
  await act(async () => root.querySelector<HTMLElement>(".brief-route button")!.click());
  await click("Review options");
  await click(action);
  const dialog = root.querySelector("dialog[open]");
  expect(dialog?.textContent).toContain("2 reminders");
  expect(dialog?.textContent).toContain("3 checks");
  expect(dialog?.textContent?.includes("can’t undo")).toBe(action === "Forget commitment");
});

it("shows the affected work before accepting a conversational correction", async () => {
  const memory = vi.fn().mockResolvedValue({ review: "preview", expiresAt: Date.now() + 30000 });
  const advisory = { id: "change", revision: 4, subject: "Delivery", account: "Workshop", status: "ready" as const,
    evidence: page.rows, proposal: { action: "correct" as const, ref: "proposal", subject: "Delivery", links: [], target: 3,
      assertion: { kind: "fact" as const, attribute: "Day", value: "Monday" }, impact } };
  await act(async () => {
    document.body.append(root);
    render(h(Reader, { snapshot: { ...snapshot, advisories: [advisory] }, memory }), root);
  });
  await act(async () => root.querySelector<HTMLElement>(".brief-route button")!.click());
  await click("Review correction");
  const dialog = root.querySelector("dialog[open]");
  expect(dialog?.textContent).toContain("Friday");
  expect(dialog?.textContent).toContain("Monday");
  expect(dialog?.textContent).toContain("2 reminders");
});

it("cancels a late preview after revocation and clears the old page", async () => {
  const request = Promise.withResolvers<ReturnType<typeof review>>();
  const records = vi.fn<RecordControl>().mockResolvedValueOnce(page).mockReturnValueOnce(request.promise).mockResolvedValue(null);
  await show(records);
  await click("Memory");
  await click("Forget");
  await show(records, { ...snapshot, sources: [] });
  await act(async () => request.resolve(review()));
  expect(records).toHaveBeenLastCalledWith({ op: "cancel", review: "review" });
  expect(root.textContent).not.toContain("Friday");
  expect(root.querySelector("dialog[open]")).toBeNull();
});

it("pages with the reviewed revision and rejects a different revision", async () => {
  const records = vi.fn<RecordControl>().mockResolvedValueOnce({ ...page, next: 3 }).mockResolvedValueOnce({ ...page, revision: 5 });
  await show(records);
  await click("Memory");
  await click("Older");
  expect(records).toHaveBeenLastCalledWith({ op: "list", source: "opaque", before: 3, revision: 4 });
  expect(root.textContent).not.toContain("Friday");
  expect(root.textContent).toContain("Reload memory");
});

it("accepts only the reviewed correction and refreshes the changed value", async () => {
  const records = vi.fn<RecordControl>().mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...review(), action: "correct", value: "Monday" })
    .mockResolvedValueOnce({ kind: "receipt", action: "correct", revision: 5 })
    .mockResolvedValueOnce({ ...page, revision: 5, rows: [{ ...page.rows[0]!, revision: 5,
      assertion: { kind: "fact", attribute: "Day", value: "Monday" } }] });
  await show(records);
  await correct();
  await click("Review correction");
  await click("Save correction");
  expect(records).toHaveBeenNthCalledWith(3, { op: "confirm", review: "review" });
  await act(async () => { await Promise.resolve(); });
  expect(root.textContent).toContain("Correction saved.");
  expect(root.textContent).toContain("Monday");
  expect(root.textContent).not.toContain("Friday");
});

it("rejects malformed or already expired history before rendering it", async () => {
  const records = vi.fn<RecordControl>().mockResolvedValueOnce({ ...page, rows: [{ ...page.rows[0]!, expiresAt: 1 }] })
    .mockResolvedValueOnce({ ...page, rows: [{ ...page.rows[0]!, origins: ["invented"] }] });
  await show(records);
  await click("Memory");
  expect(root.textContent).not.toContain("Friday");
  await click("Reload memory");
  expect(root.textContent).not.toContain("Friday");
  expect(root.textContent).not.toContain("Primary calendar");
});

it("revalidates a correction when review expires and returns focus to the draft", async () => {
  vi.useFakeTimers();
  const next = Promise.withResolvers<RecordPage>();
  const records = vi.fn<RecordControl>().mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...review(), action: "correct", value: "Monday" })
    .mockResolvedValueOnce(null).mockReturnValueOnce(next.promise);
  await show(records);
  await correct();
  await click("Review correction");
  await act(async () => vi.advanceTimersByTimeAsync(30001));
  expect(records).toHaveBeenNthCalledWith(3, { op: "cancel", review: "review" });
  expect(records).toHaveBeenNthCalledWith(4, { op: "list", source: "opaque", target: 3 });
  expect(root.querySelector("#record-value")).toBeNull();
  expect(root.textContent).not.toContain("Save correction");
  await act(async () => next.resolve({ ...page, revision: 5 }));
  const field = root.querySelector<HTMLInputElement>("#record-value");
  expect(field?.value).toBe("Monday");
  expect(document.activeElement).toBe(field);
  expect(root.querySelector("[role=alert]")?.textContent).toContain("expired");
});

it.each(["same", "changed", "missing", "account", "unavailable"])(
  "rechecks the original value once after a failed preview with %s record", async outcome => {
    const next = Promise.withResolvers<RecordPage>();
    const records = vi.fn<RecordControl>().mockResolvedValueOnce(page).mockRejectedValueOnce(Error("conflict"))
      .mockReturnValueOnce(next.promise).mockRejectedValue(Error("unavailable"));
    await show(records);
    await correct();
    await click("Review correction");
    expect(records).toHaveBeenLastCalledWith({ op: "list", source: "opaque", target: 3 });
    await act(async () => {
      if (outcome === "unavailable") next.reject(Error("unavailable"));
      else next.resolve({ ...page, account: outcome === "account" ? "Other" : page.account,
        rows: outcome === "missing" ? [] : outcome === "changed" ? [{ ...page.rows[0]!,
          assertion: { kind: "fact", attribute: "Day", value: "Wednesday" } }] : page.rows });
    });
    expect(records).toHaveBeenCalledTimes(3);
    const field = root.querySelector<HTMLInputElement>("#record-value");
    if (outcome === "same") {
      expect(field?.value).toBe("Monday");
      expect(document.activeElement).toBe(field);
    } else expect(field).toBeNull();
    expect(root.querySelector("[role=alert]")).toBeTruthy();
    expect(root.textContent).not.toContain("Other");
  });

it("starts a long removal preview at its account heading with Cancel first", async () => {
  const records = vi.fn<RecordControl>().mockResolvedValueOnce(page).mockResolvedValueOnce(review()).mockResolvedValue(null);
  await show(records);
  await click("Memory");
  const dialog = root.querySelector<HTMLElement>(".records dialog")!;
  Object.defineProperties(dialog, { scrollHeight: { value: 1100 }, clientHeight: { value: 480 } });
  dialog.scrollTop = 320;
  await click("Forget");
  expect(document.activeElement).toBe(dialog.querySelector("h3"));
  expect(dialog.scrollTop).toBe(0);
  expect(dialog.querySelector(".source-actions button")?.textContent).toBe("Cancel");
});

it("leads with the current detail while keeping the original turn available as evidence", async () => {
  const turn = { subject: "Delivery", revision: 2, learnedAt: 160, originalAt: 100, links: [],
    assertion: { kind: "quote" as const, speaker: "User", text: "Remember the umbrella." } };
  const advisory = { id: "answer", status: "ready" as const, subject: "Delivery", account: "Workshop",
    revision: 4, evidence: [turn, ...page.rows] };
  await show(vi.fn(), { ...snapshot, advisories: [advisory] });
  expect(root.querySelector(".brief .lead")?.textContent).toContain("Friday");
  await act(async () => root.querySelector<HTMLElement>(".brief-route button")!.click());
  expect(root.querySelector(".recommend")?.textContent).toContain("Friday");
  expect(root.querySelector(".memory-evidence")?.textContent).toContain("Remember the umbrella.");
  expect(root.querySelector(".memory-evidence time")?.getAttribute("datetime")).toBe(new Date(100).toISOString());
});
