import { $, escapeHtml } from "@ui/shell/dom.js";
import { bindDialogDismiss } from "./dialog.ts";

export interface ConfirmOptions {
  title: string;
  message: string;
  listItems?: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "default";
}

function confirmDialog(): HTMLDialogElement {
  return $("#confirmDialog") as HTMLDialogElement;
}

export function confirm(opts: ConfirmOptions): Promise<boolean> {
  const dlg = confirmDialog();
  if (!dlg) return Promise.resolve(false);

  const confirmLabel = opts.confirmLabel ?? "Confirm";
  const cancelLabel = opts.cancelLabel ?? "Cancel";
  const confirmClass = opts.tone === "danger" ? "btn btn-danger" : "btn btn-primary";
  const items = opts.listItems?.length
    ? `<ul id="confirmItems" class="confirm-items" aria-label="Affected workflows">${opts.listItems
        .map((item) => `<li>${escapeHtml(item)}</li>`)
        .join("")}</ul>`
    : "";
  const describedBy = items ? "confirmMessage confirmItems" : "confirmMessage";

  dlg.innerHTML = `
    <div class="confirm-panel" role="alertdialog" aria-labelledby="confirmTitle" aria-describedby="${describedBy}">
      <h2 id="confirmTitle" class="confirm-title">${escapeHtml(opts.title)}</h2>
      <p id="confirmMessage" class="confirm-message">${escapeHtml(opts.message)}</p>
      ${items}
      <div class="confirm-actions">
        <button class="btn btn-ghost" type="button" id="confirmCancel">${escapeHtml(cancelLabel)}</button>
        <button class="${confirmClass}" type="button" id="confirmOk">${escapeHtml(confirmLabel)}</button>
      </div>
    </div>
  `;

  return new Promise((resolve) => {
    const finish = (value: boolean): void => {
      dlg.removeEventListener("cancel", onCancel);
      dlg.removeEventListener("close", onClose);
      if (dlg.open) dlg.close();
      resolve(value);
    };
    const onCancel = (event: Event): void => {
      event.preventDefault();
      finish(false);
    };
    const onClose = (): void => {
      if (!dlg.open) finish(false);
    };

    $("#confirmCancel")?.addEventListener("click", () => finish(false));
    $("#confirmOk")?.addEventListener("click", () => finish(true));
    dlg.addEventListener("cancel", onCancel);
    dlg.addEventListener("close", onClose);
    bindDialogDismiss(dlg);
    dlg.showModal();
    const initialFocus = opts.tone === "danger" ? "#confirmCancel" : "#confirmOk";
    ($(initialFocus) as HTMLButtonElement | null)?.focus();
  });
}
