import type { ComponentChildren } from "preact";
import { icon } from "@ui/shell/icons.js";

/**
 * One editable row: the whole row is a real button named "Edit <label>" that
 * opens an edit dialog. An optional `aside` (for example an EditRowSwitch or a
 * "Run now" button) sits beside the button, so acting on it never opens the dialog.
 */
export function EditRow({
  label,
  hint,
  hintId,
  value,
  mono = false,
  disabled = false,
  aside,
  onOpen
}: {
  label: string;
  hint?: ComponentChildren;
  hintId?: string;
  value?: ComponentChildren;
  mono?: boolean;
  disabled?: boolean;
  aside?: ComponentChildren;
  onOpen: () => void;
}) {
  return (
    <div class={`edit-row${aside ? " has-aside" : ""}`}>
      <button type="button" class="edit-row-btn" aria-label={`Edit ${label}`} aria-describedby={hint ? hintId : undefined}
        disabled={disabled} onClick={onOpen}>
        <span class="edit-row-main">
          <span class={`edit-row-label${mono ? " is-mono" : ""}`} title={label}>{label}</span>
          {hint ? <span class="edit-row-hint" id={hintId}>{hint}</span> : null}
        </span>
        {value !== undefined && value !== null && value !== "" ? <span class="edit-row-value">{value}</span> : null}
        <span class="edit-row-chevron" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon("chevron-right", 14) }} />
      </button>
      {aside ? <div class="edit-row-aside">{aside}</div> : null}
    </div>
  );
}

/** A read-only fact row with the same rhythm as EditRow. */
export function FactRow({ label, value, mono = false }: { label: string; value: ComponentChildren; mono?: boolean }) {
  return (
    <div class="edit-row is-static is-fact-row">
      <span class="edit-row-main">
        <span class="edit-row-label">{label}</span>
      </span>
      <span class={`edit-row-value is-fact${mono ? " is-mono" : ""}`} title={typeof value === "string" ? value : undefined}>{value}</span>
    </div>
  );
}

/** On-the-spot toggle for an EditRow `aside`. Reuses the shared settings switch styles. */
export function EditRowSwitch({
  label,
  checked,
  disabled = false,
  onChange
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label class="settings-switch" title={checked ? "On" : "Off"}>
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange((e.currentTarget as HTMLInputElement).checked)}
      />
      <span class="settings-switch-track" />
    </label>
  );
}

/** A titled list of rows. */
export function EditRowList({
  title,
  description,
  actions,
  children
}: {
  title?: string;
  description?: ComponentChildren;
  actions?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section class="edit-row-section">
      {title || actions ? (
        <div class="edit-row-section-head">
          <div>
            {title ? <h3 class="edit-row-section-title">{title}</h3> : null}
            {description ? <p class="edit-row-section-desc">{description}</p> : null}
          </div>
          {actions ? <div class="edit-row-section-actions">{actions}</div> : null}
        </div>
      ) : null}
      <div class="edit-row-list">{children}</div>
    </section>
  );
}
