import type { ComponentChildren, VNode } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { SettingsSection } from "@ui/app/state.js";
import { icon } from "@ui/shell/icons.js";
import { locateSection, railLabel, RAIL_GROUPS, settingsHref } from "./sections.js";

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

export function SettingsRail({ active }: { active: SettingsSection }): VNode {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLElement>(null);
  const current = railLabel(active);
  function close() {
    setOpen(false);
    toggle.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (open) nav.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
  }, [open]);
  useEffect(() => { setOpen(false); }, [active]);
  useEffect(() => {
    if (!open) return;
    function outside(event: Event) {
      if (!nav.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  const where = locateSection(active);
  const isCurrent = (route: SettingsSection): boolean => {
    const there = locateSection(route);
    return there.tab === where.tab && there.section === where.section;
  };
  return (
    <nav ref={nav} class="settings-rail" aria-label="Settings" onKeyDown={event => {
      if (open && event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        close();
      }
    }}>
      <h1 class="settings-pagetitle">
        <span class="settings-crumb">Settings <span aria-hidden="true">/</span></span>
        <button
          ref={toggle}
          type="button"
          class="settings-rail-toggle"
          aria-expanded={open}
          aria-controls="settings-rail-list"
          onClick={() => setOpen(!open)}
        >
          <span>{current}</span>
          <span class="settings-rail-caret" aria-hidden="true"><Icon name="chevron-down" size={16} /></span>
        </button>
      </h1>
      <div id="settings-rail-list" class={`settings-rail-list${open ? " is-open" : ""}`}>
        {RAIL_GROUPS.map((group) => (
          <div key={group.label} class="settings-rail-group" role="group" aria-label={group.label}>
            <div class="settings-rail-cap" aria-hidden="true">{group.label}</div>
            {group.items.map((item) => (
              <a
                key={item.route}
                class={`settings-rail-link${isCurrent(item.route) ? " is-active" : ""}`}
                href={settingsHref(item.route)}
                aria-current={isCurrent(item.route) ? "page" : undefined}
                onClick={close}
              >
                {item.label}
              </a>
            ))}
          </div>
        ))}
      </div>
    </nav>
  );
}

export function Chip({ tone, children }: { tone?: "ok" | "info" | "warn" | "bad"; children: ComponentChildren }): VNode {
  return <span class={`settings-chip${tone ? ` is-${tone}` : ""}`}>{children}</span>;
}
