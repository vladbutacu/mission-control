// @vitest-environment happy-dom
/* global document, HTMLButtonElement, HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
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
