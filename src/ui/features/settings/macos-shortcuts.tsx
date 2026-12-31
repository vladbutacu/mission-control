import { useEffect, useState } from "preact/hooks";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import { EditRow } from "@ui/shared/components/edit-row.js";
import type { MacShortcut, MacShortcutAction, MacShortcutChange, MacShortcuts } from "../../../shared/macos-menu-shortcuts.ts";

const labels = ["Off", "⌃⌥Space", "⌃⌥M", "⌃⌥S"] as const;
const actions: Array<{ id: MacShortcutAction; label: string }> = [
  { id: "sam", label: "Sam shortcut" },
  { id: "decisions", label: "Needs you shortcut" }
];

export function MacosShortcuts({ shortcuts, disabled, onSave }: {
  shortcuts: MacShortcuts;
  disabled: boolean;
  onSave: (change: MacShortcutChange) => Promise<void>;
}) {
  const [editing, setEditing] = useState<MacShortcutAction | null>(null);
  const [value, setValue] = useState<MacShortcut>(0);
  const [base, setBase] = useState<MacShortcut>(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (editing && value === base && shortcuts[editing] !== base) {
      setBase(shortcuts[editing]);
      setValue(shortcuts[editing]);
    }
  }, [editing, value, base, shortcuts]);

  async function save() {
    if (!editing) return;
    if (shortcuts[editing] !== base) {
      setError("The shortcut changed. Reopen the editor to use the current selection.");
      return;
    }
    if (value === base) { setEditing(null); return; }
    setBusy(true);
    setError("");
    try {
      await onSave({ shortcut: editing, value, expected: base });
      setEditing(null);
    } catch (failure) {
      setError((failure as Error).message);
    } finally { setBusy(false); }
  }

  return <>
    {actions.map(action => <EditRow key={action.id} label={action.label} value={labels[shortcuts[action.id]]} disabled={disabled}
      onOpen={() => { setValue(shortcuts[action.id]); setBase(shortcuts[action.id]); setError(""); setEditing(action.id); }} />)}
    {editing && <EditDialog open title={actions.find(action => action.id === editing)!.label} busy={busy}
      dirty={value !== base} error={error} onClose={() => setEditing(null)} onSubmit={save}>
      <label>Shortcut
        <select class="select" ref={element => { if (element) element.value = String(value); }} value={value} onChange={event => setValue(Number(event.currentTarget.value) as MacShortcut)}>
          {labels.map((label, index) => <option key={label} value={index}>{label}</option>)}
        </select>
      </label>
    </EditDialog>}
  </>;
}
