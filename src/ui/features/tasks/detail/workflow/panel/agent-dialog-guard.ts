import { useEffect } from "preact/hooks";
import type { RefObject } from "preact";

import { confirm } from "@ui/overlays/confirm.js";
import { bindDialogDismiss } from "@ui/overlays/dialog.js";

/**
 * Unsaved-edit guard for the Agent and model dialog. A clean dialog closes the
 * usual way (bindDialogDismiss, Esc). A dirty one asks before Esc, the backdrop
 * or Cancel discard the changed fields.
 * shortcut: local to this dialog; swap to the shared edit-dialog primitive once it is on main.
 */
export async function requestDialogClose(
  dlg: Pick<HTMLDialogElement, "open" | "close"> | null,
  isDirty: () => boolean,
  ask: () => Promise<boolean> = askDiscard
): Promise<boolean> {
  if (!dlg?.open) return false;
  if (isDirty() && !(await ask())) return false;
  dlg.close();
  return true;
}

function askDiscard(): Promise<boolean> {
  return confirm({
    title: "Discard changes?",
    message: "You changed the agent, model or effort for this step. Closing discards those changes.",
    confirmLabel: "Discard changes",
    tone: "danger"
  });
}

export function useDiscardGuard(ref: RefObject<HTMLDialogElement | null>, isDirty: () => boolean): () => Promise<void> {
  async function requestClose(): Promise<void> {
    await requestDialogClose(ref.current, isDirty);
  }

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    bindDialogDismiss(dlg);
    // Capture runs before bindDialogDismiss's listener, so a dirty backdrop click asks first.
    const onBackdrop = (event: MouseEvent): void => {
      if (event.target !== dlg || !isDirty()) return;
      event.stopImmediatePropagation();
      void requestClose();
    };
    // The app's global Escape handler closes the topmost dialog; stop it while dirty.
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || !isDirty()) return;
      event.preventDefault();
      event.stopPropagation();
      void requestClose();
    };
    const onCancel = (event: Event): void => {
      if (!isDirty()) return;
      event.preventDefault();
    };
    dlg.addEventListener("click", onBackdrop, true);
    dlg.addEventListener("keydown", onKey);
    dlg.addEventListener("cancel", onCancel);
    return () => {
      dlg.removeEventListener("click", onBackdrop, true);
      dlg.removeEventListener("keydown", onKey);
      dlg.removeEventListener("cancel", onCancel);
    };
  });

  return requestClose;
}
