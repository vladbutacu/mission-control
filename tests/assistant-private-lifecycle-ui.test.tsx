// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.js";
import { Sources } from "../src/ui/features/assistant/viewer/sources.js";
import { projectSources, type SourceRow } from "../src/assistant/service/source-controls.ts";

it("requires review and cancellation and clears the old controls when another session disconnects", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  const control = vi.fn().mockResolvedValue({ effect: "Lock the local account.", review: "preview", expiresAt: Date.now() + 30000 });
  const click = async (label: string) => {
    const target = Array.from(root.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.textContent === label || button.getAttribute("aria-label") === label);
    expect(target, label).toBeTruthy();
    await act(async () => target!.click());
  };
  const show = (state: "active" | "disconnected") => act(async () => render(h(Reader, {
    control, snapshot: {
      health: { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" },
      items: [], sources: [{ ref: state, state, label: "1 · Mail" }],
    },
  }), root));
  try {
    await show("active");
    await click("Manage sources");
    await click("Edit 1 · Mail");
    await click("Disconnect");
    expect(root.textContent).toContain("Lock the local account.");
    await click("Cancel");
    expect(control).toHaveBeenLastCalledWith({ op: "cancel", review: "preview" });
    await click("Disconnect");
    await show("disconnected");
    expect(root.textContent).not.toContain("Confirm disconnect");
    expect(root.textContent).toContain("Disconnected · Locked");
  } finally { render(null, root); root.remove(); }
});

it("announces the selected account and the effect before a destructive confirmation", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  const effect = "Remove the saved reviews. This cannot be undone.";
  const control = vi.fn().mockResolvedValue({ effect, review: "one", expiresAt: Date.now() + 30000 });
  const button = (name: string) => Array.from(root.querySelectorAll("button")).find(
    item => (item.getAttribute("aria-label") ?? item.textContent) === name)!;
  const description = (item: HTMLButtonElement) => (item.getAttribute("aria-describedby") ?? "").split(" ")
    .map(id => document.getElementById(id)?.textContent).join(" ");
  try {
    await act(async () => render(h(Sources, { control, rows: [
      { ref: "one", label: "1 · Mail", state: "disconnected" },
    ] }), root));
    await act(async () => button("Manage sources").click());
    expect(description(button("Edit 1 · Mail"))).toContain("Disconnected · Locked");
    await act(async () => button("Edit 1 · Mail").click());
    await act(async () => button("Remove local data").click());
    expect(document.activeElement).toBe(button("Cancel"));
    for (const name of ["Confirm removal", "Cancel"]) {
      expect(description(button(name))).toContain("1 · Mail");
      expect(description(button(name))).toContain(effect);
    }
    expect(control).toHaveBeenCalledTimes(1);
  } finally { render(null, root); root.remove(); }
});

it("keeps a failed removal locked and focuses the static result even for the last account", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  const control = vi.fn();
  const show = (rows: SourceRow[]) => act(async () => render(h(Sources, { control, rows }), root));
  const session = {};
  const scope = { owner: "owner", account: "Workshop", generation: 1 };
  const receipt = () => root.querySelector(".source-receipt");
  try {
    await show(projectSources(session, [{ scope, epoch: 1, state: "disconnected" }]));
    await act(async () => root.querySelector<HTMLButtonElement>(".source-manager > button")!.click());
    await act(async () => root.querySelector<HTMLButtonElement>(".edit-row-btn")!.click());
    await show(projectSources(session, [{ scope, epoch: 2, state: "deleting" }]));
    expect(receipt()?.textContent).toContain("Removal pending");
    expect(receipt()?.getAttribute("role")).toBe("status");
    expect(root.querySelector(".edit-row-btn")).toBeNull();
    await show(projectSources(session, [{ scope, epoch: 2, state: "deleting", cleanupBlocked: true }]));
    expect(receipt()?.textContent).toContain("Removal blocked");
    expect(receipt()?.textContent).toContain("Restart Sam");
    expect(receipt()?.textContent).not.toContain("verified");
    await show(projectSources(session, [{ scope, epoch: 3, state: "removed" }]));
    expect(receipt()?.textContent).toContain("Removal verified");
    expect(receipt()?.textContent).not.toContain("Workshop");
    expect(document.activeElement).toBe(receipt());
    expect(root.querySelector(".edit-row-chevron")).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { render(null, root); root.remove(); }
});

it("keeps account labels out of the document while Sources is closed", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  const label = "1 · Private account";
  try {
    await act(async () => render(h(Sources, { control: vi.fn(), rows: [
      { ref: "one", label, state: "active" },
    ] }), root));
    expect(root.innerHTML).not.toContain(label);
    await act(async () => root.querySelector<HTMLButtonElement>(".source-manager > button")!.click());
    expect(root.textContent).toContain(label);
    await act(async () => root.querySelector<HTMLButtonElement>(".edit-dialog-close")!.click());
    expect(root.innerHTML).not.toContain(label);
  } finally { render(null, root); root.remove(); }
});
