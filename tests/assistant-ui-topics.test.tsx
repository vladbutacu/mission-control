// @vitest-environment happy-dom
/* global document, HTMLElement */
import type { Express } from "express";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { registerAssistantSimulation } from "../src/server/routes/assistant.ts";
import type { AssistantSimulation } from "../src/shared/assistant-simulation.ts";
import { Assistant } from "../src/ui/features/assistant/view.tsx";

const root = document.createElement("div");
const inbox = '[aria-label="Inbox"]';
const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;
const click = (selector: string) => act(async () => find(selector).click());

function openDescription() {
  return document.getElementById(find(inbox).getAttribute("aria-describedby") ?? "")?.textContent;
}

function expectBriefLink(destination: string) {
  const action = find(".brief .suggestion");
  expect(action.textContent?.trim()).toBe("Read the proposed reply");
  expect(action.hasAttribute("aria-label")).toBe(false);
  const caption = document.getElementById(action.getAttribute("aria-describedby") ?? "");
  expect(caption?.textContent).toBe(destination);
  expect(caption?.hidden).toBe(false);
  expect(caption?.closest(".brief")).toBe(find(".brief"));
}

function start() {
  let data!: AssistantSimulation;
  registerAssistantSimulation({
    get(path, handler) {
      if (path === "/api/assistant") handler({}, {
        set() { return this; },
        json(value: AssistantSimulation) { data = structuredClone(value); }
      });
    }
  } as Express);
  data.proposal.title = "Greenhouse delivery";
  data.feedback = { sessionId: crypto.randomUUID(), receipt: null };
  data.engineering = { source: "engineering", target: crypto.randomUUID(), revision: 1, mapping: "a".repeat(64) };
  const check = vi.fn(async () => data);
  document.body.append(root);
  render(h(Assistant, { data, retry: () => {}, check }), root);
  return { data, check };
}

afterEach(() => {
  render(null, root);
  root.remove();
});

it("links the Chat priority to one mixed Inbox topic and restores it after Discuss", async () => {
  const { data, check } = start();
  expect.soft(find(".brief h1").textContent).toBe("Greenhouse delivery");
  expectBriefLink("Inbox · 2 open");
  expect.soft(find(".count").getAttribute("aria-hidden")).toBe("true");
  expect.soft(openDescription()).toBe("2 open items");
  await click(inbox);
  expect(root.querySelectorAll(".queue li")).toHaveLength(2);
  expect(find(".queue b").textContent).toBe("Greenhouse delivery");
  await click(".queue button");
  expect(find(".reading h1").textContent).toBe("Greenhouse delivery");
  expect.soft(find(".back").textContent).toContain("2 open");
  expect.soft([...root.querySelectorAll(".reading h2")].slice(0, 2).map(node => node.textContent))
    .toEqual(["Sam’s summary", "Sources"]);
  find(".flow").scrollTop = 137;
  await click(".discuss");
  expect(find(".context b").textContent).toBe("Greenhouse delivery");
  await click(inbox);
  expect(find(".reading")).toBeTruthy();
  expect(find(".flow").scrollTop).toBe(137);
  check.mockResolvedValueOnce({ ...data, proposal: { ...data.proposal, revision: data.proposal.revision + 1 } });
  await click(inbox);
  expect(find(".reading")).toBeTruthy();
  await click(inbox);
  expect.soft(root.querySelectorAll(".queue li")).toHaveLength(2);
  expect.soft(document.activeElement === find(".queue button")).toBe(true);
});

it("counts the open topic once across its sources and drops it on expiry", async () => {
  const { data, check } = start();
  delete data.engineering;
  render(h(Assistant, { data: { ...data }, retry: () => {}, check }), root);
  expect(openDescription()).toBe("1 open item");
  expectBriefLink("Inbox · 1 open");
  await click(".suggestion");
  expect(find(".back").getAttribute("aria-label")).toBe("Back to Inbox");
  expect(find(".back small").textContent).toBe("1 open");
  expect(root.querySelectorAll(".facts small")).toHaveLength(2);
  const expired: AssistantSimulation = {
    ...data, proposal: { ...data.proposal, state: "expired" }, simulatedNow: Date.parse(data.proposal.validUntil)
  };
  await act(async () => render(h(Assistant, { data: expired, retry: () => {}, check }), root));
  expect(openDescription()).toBe("0 open items");
  expect(find(".count").textContent).toBe("0");
  expect(find(".reading")).toBeNull();
  expect(find("#adviceStatus").textContent).toBe("Advice expired.");
});

it.each(["List", "Timeline", "Preview", "malformed"])("separates conclusions from sources in a %s surface", async kind => {
  const { data } = start();
  const surface = JSON.parse(data.raw);
  surface.createSurface.components = [
    { id: "root", component: "Column", children: ["first", "mixed"] },
    { id: "first", component: "Comparison", refs: ["r0"] },
    { id: "mixed", component: kind, refs: ["r1", "r2"] }
  ];
  data.raw = JSON.stringify(surface);
  await click(inbox);
  await click(".queue button");
  const [summary, sources] = find(".reading").textContent!.split("Sources");
  expect(summary).toContain("Overlap");
  expect(summary).toContain("11:00–11:30");
  expect(summary).toContain("Friday morning is free. The supplier still needs to confirm.");
  expect(sources).not.toMatch(/Overlap|Friday morning is free/);
  expect(sources).toContain("Message time · Supplier email · Thu 17 Dec, 09:00");
  expect(sources).toContain("Event date · Calendar · Thu 17 Dec");
  for (const label of ["Overlap", "New delivery time", "Dentist booked"]) {
    expect(find(".reading").textContent!.split(label)).toHaveLength(2);
  }
  if (kind === "malformed") {
    expect(find("[data-view]")).toBeNull();
    expect(find(".fallback")).toBeTruthy();
  } else {
    const tag = kind === "List" ? "ul" : kind === "Timeline" ? "ol" : "div";
    const groups = root.querySelectorAll(`${tag}[data-view="${kind.toLowerCase()}"]`);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.textContent).toContain("Overlap");
    expect(groups[1]?.textContent).toContain("Dentist booked");
    expect(find('[data-view="comparison"]').textContent).toContain("New delivery time");
  }
});
