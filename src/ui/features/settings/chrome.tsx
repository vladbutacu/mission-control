import type { ComponentChildren, VNode } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { icon } from "@ui/shell/icons.js";
import { settingsHref, SETTINGS_TABS, TAB_SECTIONS, type SettingsTabId } from "./sections.js";

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

/** Top tab bar. Links keep every tab deep-linkable; the current one carries aria-current. */
export function SettingsTabBar({ active }: { active: SettingsTabId }): VNode {
  return (
    <nav class="settings-tabs" aria-label="Settings tabs">
      {SETTINGS_TABS.map((tab) => (
        <a
          key={tab.id}
          class={`settings-tab${active === tab.id ? " is-active" : ""}`}
          href={settingsHref(tab.route)}
          aria-current={active === tab.id ? "page" : undefined}
        >
          {tab.label}
        </a>
      ))}
    </nav>
  );
}

/** Pills for the sections of a tab (only tabs with more than one view). */
export function SettingsSectionPills({
  tab,
  active,
  onSelect
}: {
  tab: SettingsTabId;
  active: string;
  onSelect: (id: string) => void;
}): VNode | null {
  const sections = (TAB_SECTIONS as Partial<Record<SettingsTabId, ReadonlyArray<{ id: string; label: string }>>>)[tab];
  if (!sections) return null;
  return (
    <nav class="settings-pills" aria-label={`${SETTINGS_TABS.find((t) => t.id === tab)?.label ?? ""} sections`}>
      {sections.map((section) => (
        <button
          key={section.id}
          type="button"
          class={`settings-pill${active === section.id ? " is-active" : ""}`}
          aria-current={active === section.id ? "page" : undefined}
          onClick={() => onSelect(section.id)}
        >
          {section.label}
        </button>
      ))}
    </nav>
  );
}

/** A titled group of rows: one heading, an optional line of help, optional actions. */
export function SettingsBlock({
  title,
  help,
  actions,
  children
}: {
  title: string;
  help?: string | undefined;
  actions?: ComponentChildren | undefined;
  children: ComponentChildren;
}): VNode {
  return (
    <section class="settings-block" aria-label={title}>
      <div class="settings-block-head">
        <div>
          <h2 class="settings-block-title">{title}</h2>
          {help ? <p class="settings-block-help">{help}</p> : null}
        </div>
        {actions ? <div class="settings-block-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * A clickable row that opens an edit dialog. The whole row is one real button named
 * "Edit <label>"; switches that act on the spot go in `aside`, outside the button.
 */
export function RowButton({
  label,
  description,
  value,
  onOpen,
  aside
}: {
  label: string;
  description?: string | undefined;
  value?: ComponentChildren | undefined;
  onOpen: () => void;
  aside?: ComponentChildren | undefined;
}): VNode {
  return (
    <div class="settings-rowbtn-wrap">
      <button type="button" class="settings-rowbtn" aria-label={`Edit ${label}`} onClick={onOpen}>
        <span class="settings-rowbtn-copy">
          <span class="settings-rowbtn-label">{label}</span>
          {description ? <span class="settings-rowbtn-desc">{description}</span> : null}
        </span>
        {value ? <span class="settings-rowbtn-value">{value}</span> : null}
        <span class="settings-rowbtn-chevron" aria-hidden="true">›</span>
      </button>
      {aside ? <div class="settings-rowbtn-aside">{aside}</div> : null}
    </div>
  );
}

export function Chip({ tone, children }: { tone?: "ok" | "info" | "warn" | "bad"; children: ComponentChildren }): VNode {
  return <span class={`settings-chip${tone ? ` is-${tone}` : ""}`}>{children}</span>;
}

/**
 * Edit dialog on native <dialog>: title + one sentence, fields, Cancel and the one primary Save.
 * Mount it only while open so fields start from the saved values. Esc closes it and the browser
 * returns focus to the row that opened it. A destructive action sits lower left and asks first.
 */
export function EditDialog({
  title,
  description,
  onClose,
  onSave,
  saveLabel = "Save",
  saving,
  saveDisabled,
  readOnly,
  danger,
  children
}: {
  title: string;
  description?: string | undefined;
  onClose: () => void;
  onSave?: (() => void | Promise<void>) | undefined;
  saveLabel?: string | undefined;
  saving?: boolean | undefined;
  saveDisabled?: boolean | undefined;
  readOnly?: boolean | undefined;
  danger?: undefined | { label: string; confirmText: string; confirmLabel: string; onConfirm: () => void | Promise<void> };
  children: ComponentChildren;
}): VNode {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dlg = ref.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const openerLabel = opener?.getAttribute("aria-label") ?? null;
    if (dlg && !dlg.open) dlg.showModal();
    return () => {
      if (dlg?.open) dlg.close();
      // A save re-renders the row that opened this dialog; hand focus back to it (or its replacement).
      const restore = (): void => {
        const active = document.activeElement;
        if (active && active !== document.body && active.tagName !== "BODY") return;
        const target = opener?.isConnected
          ? opener
          : openerLabel
            ? document.querySelector<HTMLElement>(`[aria-label="${CSS.escape(openerLabel)}"]`)
            : null;
        target?.focus();
      };
      requestAnimationFrame(restore);
      setTimeout(restore, 300);
    };
  }, []);
  const titleId = `dlg-${title.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <dialog
      ref={ref}
      class="settings-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => { if (saving) event.preventDefault(); }}
      onClick={(event) => { if (event.target === ref.current && !saving) ref.current?.close(); }}
    >
      <form
        class="settings-dialog-panel"
        method="dialog"
        onSubmit={(event) => {
          event.preventDefault();
          if (!readOnly && onSave && !saveDisabled && !saving) void onSave();
        }}
      >
        <header class="settings-dialog-head">
          <h2 id={titleId} class="settings-dialog-title">{title}</h2>
          {description ? <p class="settings-dialog-desc">{description}</p> : null}
        </header>
        <div class="settings-dialog-body">{children}</div>
        <footer class="settings-dialog-foot">
          {danger ? (
            <DangerAction {...danger} disabled={saving} />
          ) : <span />}
          <div class="settings-dialog-actions">
            <button type="button" class="btn" disabled={saving} onClick={() => ref.current?.close()}>
              {readOnly ? "Close" : "Cancel"}
            </button>
            {readOnly ? null : (
              <button type="submit" class="btn btn-primary" disabled={saving || saveDisabled}>
                {saving ? "Saving…" : saveLabel}
              </button>
            )}
          </div>
        </footer>
      </form>
    </dialog>
  );
}

function DangerAction({
  label,
  confirmText,
  confirmLabel,
  onConfirm,
  disabled
}: {
  label: string;
  confirmText: string;
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
  disabled?: boolean | undefined;
}): VNode {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" class="settings-danger-link" disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  }
  return (
    <div class="settings-danger-confirm" role="alert">
      <span>{confirmText}</span>
      <button type="button" class="btn btn-sm" onClick={() => setAsking(false)}>Keep it</button>
      <button type="button" class="btn btn-sm btn-danger" disabled={disabled} onClick={() => void onConfirm()}>
        {confirmLabel}
      </button>
    </div>
  );
}
