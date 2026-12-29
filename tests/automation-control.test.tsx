// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { AutomationControl } from "../src/ui/features/connectors/automation-control.tsx";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@ui/data/api.js", () => ({ api }));

it("shows only explicitly selected sources and the owner for the active account", async () => {
  const host = document.createElement("div");
  api.mockResolvedValue([{source:"acme/demo", authors:["3","9"], account:"3", paused:false,poll:{state:"partial",nextCheckAt:"2026-01-01T10:00:00Z",message:"Incomplete page"}}]);
  await act(async () => render(h(AutomationControl, { id:"gh", provider:"github", account:"Fixture" }), host));
  await act(async () => Promise.resolve());
  expect(api.mock.calls[0]?.[0]).toBe("/api/connectors/gh/automation");
  expect(host.textContent).toContain("acme/demo");
  expect(host.textContent).toContain("Fixture");
  expect(host.textContent).toContain("Incomplete page");
  expect(host.textContent).toContain("Next check");
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Edit acme/demo"]')).toBeTruthy();
  act(() => render(null,host));
});
