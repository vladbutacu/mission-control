// @vitest-environment happy-dom
/* global document, HTMLSelectElement, HTMLButtonElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { MacosShortcuts } from "../src/ui/features/settings/macos-shortcuts.tsx";

const root = document.createElement("main");
document.body.appendChild(root);
afterEach(() => { act(() => render(null, root)); });

it("saves the selected shortcut and leaves the dialog open on a rejected change", async () => {
  const save = vi.fn().mockRejectedValueOnce(Error("Shortcut unavailable.")).mockResolvedValueOnce(undefined);
  act(() => render(h(MacosShortcuts, { shortcuts: { sam: 1, decisions: 2 }, disabled: false, onSave: save }), root));
  act(() => root.querySelector<HTMLButtonElement>('[aria-label="Edit Sam shortcut"]')!.click());
  await vi.waitFor(() => expect(root.querySelector("select")).not.toBeNull());
  const select = root.querySelector<HTMLSelectElement>("select")!;
  act(() => { select.value = "3"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  const submit = root.querySelector<HTMLButtonElement>(".edit-dialog-footer .btn-primary")!;
  act(() => submit.click());
  await vi.waitFor(() => expect(root.textContent).toContain("Shortcut unavailable."));
  expect(save).toHaveBeenCalledWith({ shortcut: "sam", value: 3, expected: 1 });
  act(() => submit.click());
  await vi.waitFor(() => expect(root.querySelector("dialog")).toBeNull());
});

it("disables shortcut edits when the companion is stopped", () => {
  act(() => render(h(MacosShortcuts, { shortcuts: { sam: 0, decisions: 0 }, disabled: true, onSave: vi.fn() }), root));
  expect(root.querySelector<HTMLButtonElement>('[aria-label="Edit Needs you shortcut"]')?.disabled).toBe(true);
});

it("updates a clean editor and rejects a conflicting native change", async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const show = (sam: 0 | 1 | 2 | 3) => act(() => render(h(MacosShortcuts, { shortcuts: { sam, decisions: 0 }, disabled: false, onSave: save }), root));
  show(1);
  act(() => root.querySelector<HTMLButtonElement>('[aria-label="Edit Sam shortcut"]')!.click());
  await vi.waitFor(() => expect(root.querySelector("select")?.value).toBe("1"));
  show(2);
  await vi.waitFor(() => expect(root.querySelector("select")?.value).toBe("2"));
  const select = root.querySelector<HTMLSelectElement>("select")!;
  act(() => { select.value = "3"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  show(0);
  const submit = root.querySelector<HTMLButtonElement>(".edit-dialog-footer .btn-primary")!;
  act(() => submit.click());
  await vi.waitFor(() => expect(root.textContent).toContain("changed"));
  expect(save).not.toHaveBeenCalled();
});
