// @vitest-environment happy-dom
/** @jsxImportSource preact */
/* global document, HTMLElement, HTMLButtonElement, HTMLInputElement, HTMLDialogElement, MouseEvent */
import { render, type VNode } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditDialog, EditField } from "../src/ui/shared/components/edit-dialog.tsx";
import { EditRow, EditRowSwitch } from "../src/ui/shared/components/edit-row.tsx";

let root: HTMLElement;

function mount(node: VNode) {
  root = document.createElement("div");
  document.body.appendChild(root);
  act(() => render(node, root));
}

afterEach(() => {
  act(() => render(null, root));
  root.remove();
});

function Harness({
  onSwitch = () => {},
  onSave = () => {},
  onDelete = () => {},
  trackDirty = false
}: {
  onSwitch?: (v: boolean) => void;
  onSave?: (value: string) => void;
  onDelete?: () => void;
  trackDirty?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState("claude");
  const [draft, setDraft] = useState(saved);
  return (
    <div>
      <EditRow
        label="Default agent"
        value={saved}
        onOpen={() => {
          setDraft(saved);
          setOpen(true);
        }}
        aside={<EditRowSwitch label="Enable Default agent" checked onChange={onSwitch} />}
      />
      <EditDialog
        open={open}
        title="Default agent"
        description="Used when a ticket names no agent."
        dirty={trackDirty && draft !== saved}
        onClose={() => setOpen(false)}
        onSubmit={() => {
          setSaved(draft);
          onSave(draft);
          setOpen(false);
        }}
        destructive={{
          label: "Remove override…",
          confirmText: "Remove the override?",
          confirmLabel: "Remove",
          onConfirm: () => {
            onDelete();
            setOpen(false);
          }
        }}
      >
        <EditField label="Agent" htmlFor="agent-field">
          <input id="agent-field" value={draft} onInput={(e) => setDraft((e.currentTarget as HTMLInputElement).value)} />
        </EditField>
      </EditDialog>
    </div>
  );
}

const rowButton = () => root.querySelector<HTMLButtonElement>(".edit-row-btn")!;
const dialog = () => root.querySelector<HTMLDialogElement>("dialog.edit-dialog")!;
const button = (text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("dialog button")].find((b) => b.textContent?.trim() === text)!;
const click = (el: HTMLElement) => act(() => el.click());
const esc = () =>
  act(() => {
    dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
  });

function openFromRow() {
  rowButton().focus();
  click(rowButton());
}

describe("catalog edit primitives", () => {
  it("names the row button 'Edit <label>' and opens the dialog with focus on the first field", () => {
    mount(<Harness />);
    expect(rowButton().getAttribute("aria-label")).toBe("Edit Default agent");
    expect(rowButton().tagName).toBe("BUTTON");
    openFromRow();
    expect(dialog().open).toBe(true);
    expect(document.activeElement?.id).toBe("agent-field");
  });

  it("returns focus to the opener when the parent removes a saved dialog", () => {
    function SaveDialog() {
      const [open, setOpen] = useState(false);
      return <div>
        <button id="capture-note" onClick={() => setOpen(true)}>Capture</button>
        {open && <EditDialog open title="Details" onClose={() => setOpen(false)} onSubmit={() => setOpen(false)}>
          <input id="content" />
        </EditDialog>}
      </div>;
    }
    mount(<SaveDialog />);
    const capture = root.querySelector<HTMLButtonElement>("#capture-note")!;
    capture.focus();
    click(capture);
    expect(document.activeElement?.id).toBe("content");
    act(() => root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(capture);
  });

  it("does not steal focus from a new field when the native close event arrives late", () => {
    mount(<Harness />);
    openFromRow();
    const search = document.createElement("input");
    root.appendChild(search);
    dialog().removeAttribute("open");
    search.focus();
    act(() => dialog().dispatchEvent(new Event("close")));
    expect(document.activeElement).toBe(search);
  });

  it("Esc closes the dialog and returns focus to the row", () => {
    mount(<Harness />);
    openFromRow();
    esc();
    expect(dialog().open).toBe(false);
    expect(document.activeElement).toBe(rowButton());
  });

  it("Cancel and Save both return focus to the row; Save submits the draft", () => {
    const onSave = vi.fn();
    mount(<Harness onSave={onSave} />);
    openFromRow();
    click(button("Cancel"));
    expect(dialog().open).toBe(false);
    expect(document.activeElement).toBe(rowButton());

    openFromRow();
    const input = root.querySelector<HTMLInputElement>("#agent-field")!;
    act(() => {
      input.value = "codex";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onSave).toHaveBeenCalledWith("codex");
    expect(dialog().open).toBe(false);
    expect(document.activeElement).toBe(rowButton());
  });

  it("the switch beside a row acts on the spot and does not open the dialog", () => {
    const onSwitch = vi.fn();
    mount(<Harness onSwitch={onSwitch} />);
    const sw = root.querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(rowButton().contains(sw)).toBe(false);
    click(sw);
    expect(onSwitch).toHaveBeenCalledWith(false);
    expect(dialog().open).toBe(false);
  });

  it("the destructive action asks inline first: Keep it backs out, the red action confirms", () => {
    const onDelete = vi.fn();
    mount(<Harness onDelete={onDelete} />);
    openFromRow();
    click(button("Remove override…"));
    expect(root.querySelector(".edit-dialog-confirm-text")?.textContent).toBe("Remove the override?");
    expect(document.activeElement?.textContent?.trim()).toBe("Keep it");
    click(button("Keep it"));
    expect(onDelete).not.toHaveBeenCalled();
    expect(button("Remove override…")).toBeTruthy();

    click(button("Remove override…"));
    click(button("Remove"));
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
  });

  it("closing with unsaved changes asks 'Discard your changes?' with Keep editing focused", () => {
    mount(<Harness trackDirty />);
    openFromRow();
    const input = root.querySelector<HTMLInputElement>("#agent-field")!;
    act(() => {
      input.value = "codex";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    for (const attempt of [() => esc(), () => click(button("Cancel")), () => click(root.querySelector<HTMLButtonElement>(".edit-dialog-close")!), () => act(() => dialog().dispatchEvent(new MouseEvent("click", { bubbles: true })))]) {
      attempt();
      expect(dialog().open).toBe(true);
      expect(root.querySelector(".edit-dialog-confirm-text")?.textContent).toBe("Discard your changes?");
      expect(document.activeElement?.textContent?.trim()).toBe("Keep editing");
      click(button("Keep editing"));
      expect(root.querySelector<HTMLInputElement>("#agent-field")!.value).toBe("codex");
    }

    click(button("Cancel"));
    click(button("Discard"));
    expect(dialog().open).toBe(false);
    expect(document.activeElement).toBe(rowButton());
  });

  it("a second Esc on 'Discard your changes?' means Keep editing", () => {
    mount(<Harness trackDirty />);
    openFromRow();
    const input = root.querySelector<HTMLInputElement>("#agent-field")!;
    act(() => {
      input.value = "codex";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    esc();
    expect(root.querySelector(".edit-dialog-confirm-text")?.textContent).toBe("Discard your changes?");
    // The browser closes the dialog by itself on the second Esc, with no cancelable cancel event.
    act(() => dialog().close());
    expect(dialog().open).toBe(true);
    expect(root.querySelector(".edit-dialog-confirm-text")).toBeNull();
    expect(root.querySelector<HTMLInputElement>("#agent-field")!.value).toBe("codex");
  });

  it("closing without changes does not ask", () => {
    mount(<Harness trackDirty />);
    openFromRow();
    click(button("Cancel"));
    expect(dialog().open).toBe(false);
  });
});
