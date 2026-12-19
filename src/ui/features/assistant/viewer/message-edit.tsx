import { useRef, useState } from "preact/hooks";
import { EditDialog } from "../../../shared/components/edit-dialog.js";
import { EditRow } from "../../../shared/components/edit-row.js";
import type { Chat, usePrivateChat } from "./private-chat.js";

type Turn = Chat["turns"][number];
type Personal = ReturnType<typeof usePrivateChat>;

export function useMessageEdit(personal: Personal | undefined, revision: number | undefined) {
  const [edit, select] = useState<{ id: string; text: string; revision: number | undefined } | null>(null);
  const [error, report] = useState("");
  const [busy, wait] = useState(false);
  const restore = useRef<{ id: string; revision: number | undefined } | null>(null);
  const editor = useRef<HTMLDivElement>(null);
  const active = useRef(false);
  const stale = edit && edit.revision !== revision;
  async function apply(target?: string) {
    if (!personal || active.current || personal.pending || stale) return;
    if (!target && !edit?.text.trim()) return report("Enter a message.");
    active.current = true;
    wait(true);
    report("");
    restore.current = { id: target ?? edit!.id, revision };
    if (edit) select(null);
    try {
      if (target) await personal.run({ action: "version", target });
      else if (edit) await personal.revise(edit.id, edit.text);
    } catch {
      restore.current = null;
      if (edit) select(edit);
      report(target ? "Couldn’t open this version. Try again." : "Sam couldn’t reply. Try again.");
    } finally {
      active.current = false;
      wait(false);
    }
  }
  function controls(turn: Turn) {
    const { id, versions = [] } = turn;
    if (!personal || !id || turn.editable === false) return null;
    const index = versions.indexOf(id);
    const disabled = busy || !!personal.pending;
    return <div class="version-tools" ref={node => {
      const previous = restore.current;
      if (!node || busy || !previous || previous.revision === revision || !versions.includes(previous.id)) return;
      restore.current = null;
      const modal = editor.current?.querySelector("dialog");
      const focus = () => {
        if (document.activeElement === document.body || modal?.contains(document.activeElement)) {
          node.querySelector<HTMLButtonElement>(".edit-row-btn")?.focus();
        }
      };
      if (modal?.open) modal.addEventListener("close", focus, { once: true });
      else focus();
    }}>
      {versions.length > 1 && index >= 0 && <>
        <button type="button" aria-label="Previous version" disabled={disabled || !index}
          onClick={() => void apply(versions[index - 1])}>‹</button>
        <span>{index + 1} / {versions.length}</span>
        <button type="button" aria-label="Next version" disabled={disabled || index === versions.length - 1}
          onClick={() => void apply(versions[index + 1])}>›</button>
      </>}
      <EditRow label="message" value="Edit" disabled={disabled} onOpen={() => {
        report("");
        select({ id, text: turn.text, revision });
      }} />
    </div>;
  }
  return {
    controls: personal ? controls : undefined,
    dialog: personal && <div class="source-manager message-edit" ref={editor}>
      {!edit && error && <small role="alert">{error}</small>}
      <EditDialog open={!!edit} title="Edit message" readOnly={!!stale && !busy} busy={busy} dirty={busy} primaryLabel="Send edit"
        onClose={() => { select(null); report(""); }} onSubmit={() => apply()}>
        {edit && <div class="draft-edit">
          <textarea aria-label="Message" rows={4} maxLength={1024} readOnly={busy || !!stale}
            value={edit.text} onInput={event => select({ ...edit, text: event.currentTarget.value })} />
          {!busy && stale && <small role="alert">This chat changed. Copy your edit and reopen the message.</small>}
          {!busy && !stale && error && <small role="alert">{error}</small>}
        </div>}
      </EditDialog>
    </div>,
  };
}
