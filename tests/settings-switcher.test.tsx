// @vitest-environment happy-dom
/* global document, HTMLButtonElement, KeyboardEvent, MouseEvent */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it } from "vitest";
import { SettingsRail } from "../src/ui/features/settings/chrome.tsx";

afterEach(() => render(null, document.body));

it("opens on the current section, returns focus on Escape or selection and dismisses outside", () => {
  act(() => render(h(SettingsRail, { active: "connectors" }), document.body));
  const toggle = document.querySelector<HTMLButtonElement>("h1 button")!;
  const active = document.querySelector('[aria-current="page"]');
  const list = document.getElementById("settings-rail-list")!;
  expect(toggle.textContent).toContain("Connectors");
  act(() => toggle.click());
  expect(document.activeElement).toBe(active);
  list.scrollTop = 42;
  act(() => active!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  act(() => toggle.click());
  expect(list.scrollTop).toBe(42);
  act(() => document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  act(() => toggle.click());
  act(() => document.querySelector<HTMLButtonElement>('a[href$="section=skills"]')!.click());
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});
