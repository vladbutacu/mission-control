import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { icon } from "@ui/shell/icons.js";

export interface EditDialogDestructive {
  /** Lower-left red text button, for example "Disconnect…". */
  label: string;
  /** Sentence shown in the inline confirm, for example "Disconnect GitHub? Live sync stops." */
  confirmText: string;
  /** Red confirm button, for example "Disconnect". */
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
}

const FIELD_SELECTOR =
  "[data-autofocus], input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled])";

/**
 * Native-<dialog> edit modal: title and one sentence, grouped fields, a closed
 * Advanced block, Cancel + one primary, and an optional red destructive action
 * at the lower left that swaps the footer for an inline confirm. Focus moves to
 * the first field on open and back to the opener on close; Esc and the backdrop
 * close it. At 700px and below CSS turns it into a full-screen sheet.
 */
export function EditDialog({
  open,
  title,
  description,
  primaryLabel = "Save",
  busy = false,
  readOnly = false,
  advanced,
  destructive,
  error,
  dirty = false,
  onClose,
  onSubmit,
  children
}: {
  open: boolean;
  title: string;
  description?: ComponentChildren;
  primaryLabel?: string;
  busy?: boolean;
  /** Read-only dialogs show one Close button and no primary. */
  readOnly?: boolean;
  advanced?: ComponentChildren;
  destructive?: EditDialogDestructive;
  error?: string | null;
  /** True while fields differ from what was saved; closing then asks "Discard your changes?". */
  dirty?: boolean;
  onClose: () => void;
  onSubmit?: () => void | Promise<void>;
  children?: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [confirming, setConfirming] = useState<null | "destructive" | "discard">(null);
  // True while the parent wants the dialog open; read when the browser closes it by itself.
  const wantOpen = useRef(open);
  wantOpen.current = open;
  // Read by the native close handler, which is bound once.
  const latest = useRef({ guarded: dirty && !readOnly, onClose });
  latest.current = { guarded: dirty && !readOnly, onClose };
  const titleId = useRef(`edit-dialog-${Math.random().toString(36).slice(2, 9)}`).current;

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setConfirming(null);
      dlg.showModal();
      const first = dlg.querySelector(".edit-dialog-body")?.querySelector<HTMLElement>(FIELD_SELECTOR);
      (first ?? dlg.querySelector<HTMLElement>(".edit-dialog-footer button"))?.focus();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  // The inline confirm takes focus so Esc/Enter act on it, and gives it back to the trigger.
  const previous = useRef<typeof confirming>(null);
  useEffect(() => {
    const dlg = ref.current;
    const was = previous.current;
    previous.current = confirming;
    if (!dlg?.open) return;
    if (confirming) dlg.querySelector<HTMLElement>(".edit-dialog-footer [data-autofocus]")?.focus();
    else if (was === "destructive") dlg.querySelector<HTMLElement>(".edit-dialog-destructive")?.focus();
    else if (was === "discard") dlg.querySelector<HTMLElement>(".edit-dialog-footer .btn-primary, .edit-dialog-footer .btn")?.focus();
  }, [confirming]);

  // Return focus to the opener whenever the dialog closes (Esc, Cancel, Save, unmount).
  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    const restoreFocus = () => {
      const target = opener.current;
      opener.current = null;
      // A native close can arrive after the user has already moved to another control.
      if (target?.isConnected && (document.activeElement === document.body || dlg.contains(document.activeElement))) {
        target.focus();
      }
    };
    const onNativeClose = () => {
      // The browser can close a native dialog without a cancelable `cancel` event: on a second
      // Esc with no key or click in between, or on the first Esc when the page has had no user
      // activation since the dialog opened. With unsaved changes, keep the dialog: a second Esc
      // on "Discard your changes?" means Keep editing. Without them, the close stands.
      if (wantOpen.current && latest.current.guarded) {
        dlg.showModal();
        setConfirming(null);
        return;
      }
      if (wantOpen.current) latest.current.onClose();
      restoreFocus();
    };
    dlg.addEventListener("close", onNativeClose);
    return () => {
      dlg.removeEventListener("close", onNativeClose);
      if (dlg.open) dlg.close();
      restoreFocus();
    };
  }, []);

  /** Every non-saving way out goes through here: Cancel, Esc, backdrop, the × button. */
  const requestClose = () => {
    if (busy) return;
    if (confirming) setConfirming(null);
    else if (dirty && !readOnly) setConfirming("discard");
    else onClose();
  };

  return (
    <dialog
      ref={ref}
      class="edit-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        // Esc: let the component own `open` so state and DOM never disagree.
        e.preventDefault();
        requestClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) requestClose();
      }}
    >
      <form
        class="edit-dialog-panel"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !readOnly && onSubmit) void onSubmit();
        }}
      >
        <header class="edit-dialog-head">
          <div class="edit-dialog-head-text">
            <h2 class="edit-dialog-title" id={titleId}>
              {title}
            </h2>
            {description ? <p class="edit-dialog-desc">{description}</p> : null}
          </div>
          <button type="button" class="edit-dialog-close" aria-label="Close" onClick={requestClose} disabled={busy}>
            <span dangerouslySetInnerHTML={{ __html: icon("x", 16) }} />
          </button>
        </header>
        <div class="edit-dialog-body">
          {children}
          {advanced ? (
            <details class="edit-dialog-advanced">
              <summary>Advanced</summary>
              <div class="edit-dialog-advanced-body">{advanced}</div>
            </details>
          ) : null}
          {error ? (
            <p class="edit-dialog-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        {confirming === "discard" ? (
          <footer class="edit-dialog-footer is-confirm" role="group" aria-label="Unsaved changes">
            <p class="edit-dialog-confirm-text">Discard your changes?</p>
            <div class="edit-dialog-footer-actions">
              <button type="button" class="btn" data-autofocus onClick={() => setConfirming(null)}>
                Keep editing
              </button>
              <button type="button" class="btn btn-danger" onClick={onClose}>
                Discard
              </button>
            </div>
          </footer>
        ) : confirming === "destructive" && destructive ? (
          <footer class="edit-dialog-footer is-confirm" role="group" aria-label="Confirm">
            <p class="edit-dialog-confirm-text">{destructive.confirmText}</p>
            <div class="edit-dialog-footer-actions">
              <button type="button" class="btn" data-autofocus onClick={() => setConfirming(null)} disabled={busy}>
                Keep it
              </button>
              <button
                type="button"
                class="btn btn-danger"
                disabled={busy}
                onClick={() => void destructive.onConfirm()}
              >
                {destructive.confirmLabel}
              </button>
            </div>
          </footer>
        ) : (
          <footer class="edit-dialog-footer">
            {destructive ? (
              <button type="button" class="edit-dialog-destructive" onClick={() => setConfirming("destructive")} disabled={busy}>
                {destructive.label}
              </button>
            ) : null}
            <div class="edit-dialog-footer-actions">
              {readOnly ? (
                <button type="button" class="btn btn-primary" onClick={onClose}>
                  Close
                </button>
              ) : (
                <>
                  <button type="button" class="btn" onClick={requestClose} disabled={busy}>
                    Cancel
                  </button>
                  <button type="submit" class="btn btn-primary" disabled={busy}>
                    {busy ? "Saving…" : primaryLabel}
                  </button>
                </>
              )}
            </div>
          </footer>
        )}
      </form>
    </dialog>
  );
}

/** A labelled group of fields inside an EditDialog. */
export function EditGroup({ title, hint, children }: { title?: string; hint?: ComponentChildren; children: ComponentChildren }) {
  return (
    <fieldset class="edit-group">
      {title ? <legend class="edit-group-title">{title}</legend> : null}
      {hint ? <p class="edit-group-hint">{hint}</p> : null}
      <div class="edit-group-fields">{children}</div>
    </fieldset>
  );
}

/** One labelled field. `htmlFor` must match the control's id. */
export function EditField({
  label,
  htmlFor,
  hint,
  children
}: {
  label: string;
  htmlFor: string;
  hint?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <div class="edit-field">
      <label class="edit-field-label" for={htmlFor}>
        {label}
      </label>
      {children}
      {hint ? <p class="edit-field-hint">{hint}</p> : null}
    </div>
  );
}
