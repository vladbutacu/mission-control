import type { ComponentChildren, VNode } from "preact";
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

export function Chip({ tone, children }: { tone?: "ok" | "info" | "warn" | "bad"; children: ComponentChildren }): VNode {
  return <span class={`settings-chip${tone ? ` is-${tone}` : ""}`}>{children}</span>;
}
