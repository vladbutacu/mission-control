import type { ComponentChildren, VNode } from "preact";
import { useState } from "preact/hooks";
import type { SettingsSection } from "@ui/app/state.js";
import { icon } from "@ui/shell/icons.js";
import { locateSection, railLabel, RAIL_GROUPS, settingsHref } from "./sections.js";

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

/**
 * The Settings rail: one level of navigation, grouped. Every item is a link, so every page keeps its URL.
 * From 1081px it is a column; below that it is a button that opens the same list.
 */
export function SettingsRail({ active }: { active: SettingsSection }): VNode {
  const [open, setOpen] = useState(false);
  const current = railLabel(active);
  const where = locateSection(active);
  const isCurrent = (route: SettingsSection): boolean => {
    const there = locateSection(route);
    return there.tab === where.tab && there.section === where.section;
  };
  return (
    <nav class="settings-rail" aria-label="Settings">
      <button
        type="button"
        class="settings-rail-toggle"
        aria-expanded={open}
        aria-controls="settings-rail-list"
        onClick={() => setOpen(!open)}
      >
        <span>{current}</span>
        <span class="settings-rail-caret" aria-hidden="true"><Icon name="chevron-down" size={16} /></span>
      </button>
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
                onClick={() => setOpen(false)}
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
