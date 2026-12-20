// @vitest-environment happy-dom
/* global document, HTMLButtonElement, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.js";

it("announces access loss outside Sources and clears it after renewed consent without moving focus", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  const control = vi.fn();
  const label = "1 · Private account";
  const show = (lost: boolean, blocked = false) => act(async () => render(h(Reader, {
    control, snapshot: {
      health: { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: blocked ? "blocked" : "ready" },
      items: [], sources: [{ ref: lost ? "revoked" : "granted", label, state: "active",
        google: { gmail: !lost, calendar: null, reauthorize: lost } }],
    },
  }), root));
  const status = () => root.querySelector(".flow:not([hidden]) .monitor");
  try {
    await show(false);
    expect(status()?.textContent).not.toContain("access ended");
    await show(true);
    expect(status()?.textContent).toContain("Simulated Google access ended");
    expect(status()?.getAttribute("role")).toBe("status");
    expect(status()?.textContent).toContain("Manage sources");
    expect(root.textContent).not.toContain(label);
    await act(async () => root.querySelector<HTMLButtonElement>('[aria-label="Inbox"]')!.click());
    const search = root.querySelector<HTMLInputElement>("input")!;
    search.focus();
    expect(status()?.textContent).toContain("Manage sources");
    await show(true, true);
    expect(status()?.textContent).toContain("access ended");
    expect(status()?.textContent).toContain("Some updates couldn’t be read");
    await show(false, true);
    expect(status()?.textContent).not.toContain("access ended");
    expect(status()?.textContent).toContain("Some updates couldn’t be read");
    expect(document.activeElement).toBe(search);
    expect(root.textContent).not.toContain(label);
    expect(control).not.toHaveBeenCalled();
  } finally { render(null, root); root.remove(); }
});
