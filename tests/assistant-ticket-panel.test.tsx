// @vitest-environment happy-dom
/* global document, HTMLButtonElement, HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { PersonalReader } from "../src/ui/features/assistant/viewer/personal.tsx";
import { TicketPanel } from "../src/ui/features/assistant/viewer/ticket-panel.tsx";
import type { TicketCommand, TicketControl } from "../src/shared/assistant-tickets.ts";

it("requires a preview and explicit consent before creating a ticket", async () => {
  const host = document.createElement("div");
  const draft = { projectId: "p", workflowId: "w", title: "Repair", request: "Fix export", criteria: ["Works"] };
  const control = vi.fn(async (command: TicketCommand) => {
    if (command.action === "settings") return { projects: [{ id: "p", name: "Portal", granted: true }], workflows: [{ id: "w", name: "Feature" }] };
    if (command.action === "preview") return { ref: "review", draft: command.draft, project: "Portal", workflow: "Feature", matches: [] };
    if (command.action === "confirm") return { id: "t", title: "Repair", url: "http://127.0.0.1:123/#/task/t" };
    return [];
  });
  const click = async (label: string) => {
    const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === label);
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  };
  await act(async () => render(h(TicketPanel, { control: control as TicketControl, chatId: "chat", close: vi.fn() }), host));
  await vi.waitFor(() => expect(host.querySelectorAll("select")).toHaveLength(2));
  const select = (index: number, value: string) => {
    const el = host.querySelectorAll<HTMLSelectElement>("select")[index]!;
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  await act(async () => { select(0, "p"); select(1, "w"); });
  for (const [index, value] of [draft.title, draft.request, draft.criteria[0]!].entries()) {
    const el = host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input[type=text],textarea")[index]!;
    await act(async () => { el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); });
  }
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(control.mock.calls.some(([c]) => c.action === "confirm")).toBe(false);
  await vi.waitFor(() => expect(host.textContent).toContain("Fix export"));
  await click("Create ticket");
  expect(control).toHaveBeenCalledWith({ action: "confirm", ref: "review", retain: false });
  await vi.waitFor(() => expect(host.querySelector("a")?.textContent).toContain("Repair"));
  act(() => render(null, host));
});

it("keeps per-ticket delivery choices editable and sends the exact suggestion to Gmail review", async () => {
  const host = document.createElement("div");
  const suggestion = { ref: "handoff-1", task: { id: "ticket-1", name: "Repair" }, environments: ["staging"],
    selection: { environment: "staging", milestone: "validated" as const }, fingerprint: "fingerprint-1",
    body: "The change was deployed to staging and passed its configured validation check.",
    supportingEvents: ["Merged 2026-01-01 at revision-1", "validated revision-1 at 2026-01-01"], qualified: false };
  const control = vi.fn(async (command: TicketCommand) => {
    if (command.action === "origin-associations") return [{ ref: "handoff-1", link: { id: "ticket-1", title: "Repair", url: "http://127.0.0.1/task/ticket-1" } }];
    if (command.action === "followup-options") return { ref: command.ref, task: { id: "ticket-1", name: "Repair" }, environments: ["staging"], selection: suggestion.selection };
    if (command.action === "followup") return suggestion;
    return null;
  });
  const click = async (label: string) => {
    const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(row => row.textContent === label);
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  };
  const close = vi.fn();
  try {
    await act(async () => render(h(TicketPanel, { control: control as TicketControl, inboxRef: "inbox-1", close }), host));
    await vi.waitFor(() => expect(host.textContent).toContain("Repair"));
    await click("Prepare update");
    expect(host.textContent).toContain("validated revision-1");
    const body = host.querySelector("textarea[aria-label='Proposed response']") ?? host.querySelectorAll("textarea").item(0);
    await act(async () => { body.value = "A qualified update"; body.dispatchEvent(new Event("input", { bubbles: true })); });
    await click("Review reply in Gmail");
    expect(close).toHaveBeenCalledOnce();
    expect(control).toHaveBeenLastCalledWith({ action: "reply-preview", ref: "handoff-1", environment: "staging",
      milestone: "validated", fingerprint: "fingerprint-1", body: "A qualified update" });
    await click("Unlink conversation");
    expect(control).toHaveBeenCalledWith({ action: "unlink", ref: "handoff-1" });
    await act(async () => render(null, host));
    const display = (review: boolean) => render(h(PersonalReader, {
      initialPage: "today", tickets: control as TicketControl, send: vi.fn(), clearChat: vi.fn(), act: vi.fn(),
      chat: { turns: [] },
      profile: { dashboard: "https://dashboard.invalid", model: "fixture", destination: "model.invalid",
        context: "one", name: "Sam", timeZone: "UTC", sources: [],
        inbox: [{ ref: "inbox-1", title: "Export", detail: "Customer report", at: 1,
          source: { provider: "Gmail", account: "me@example.test" } }],
        ...(review && { proposal: { ref: "reply", allowed: true, kind: "google" as const, change: {
          kind: "mail" as const, account: "me@example.test", to: "customer@example.test", subject: "Re: Export", body: suggestion.body,
          reply: { thread: "thread", message: "original", messageId: "<report@example.test>", to: "customer@example.test", subject: "Re: Export" }
        } } })
      }
    }), host);
    await act(async () => display(false));
    await click("Draft ticket from summary");
    await vi.waitFor(() => expect(host.textContent).toContain("Prepare update"));
    await click("Prepare update");
    await click("Review reply in Gmail");
    await act(async () => display(true));
    expect(host.querySelector('[aria-label="Project ticket handoff"]')).toBeNull();
    expect(host.textContent).toContain("customer@example.test");
    expect(host.textContent).toContain("Send email");
  } finally { act(() => render(null, host)); }
});
