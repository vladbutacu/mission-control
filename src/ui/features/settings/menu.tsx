import type { VNode } from "preact";
import { icon } from "@ui/shell/icons.js";
import type { SettingsSection } from "@ui/app/state.js";

/** Panels that embed a catalog shell and size to the whole detail pane. */
export const SYSTEM_SECTIONS = new Set<SettingsSection>([
  "connectors",
  "skills",
  "workflows",
  "maintenance"
]);

/**
 * Ids are routes (`#/settings?section=<id>`), app state and audit-script keys:
 * rename labels freely, never the ids.
 */
export const SECTION_GROUPS: Array<{
  label: string;
  items: Array<{ id: SettingsSection; icon: string; name: string; sub: string }>;
}> = [
  {
    label: "Agents & runs",
    items: [
      { id: "agents", icon: "bot", name: "Agents", sub: "Default agent · tools & pools" },
      { id: "monitoring", icon: "clock", name: "Run warnings", sub: "Stall & long-run warnings" }
    ]
  },
  {
    label: "Projects",
    items: [
      { id: "projects", icon: "inbox", name: "Repositories", sub: "Pause, repoint or remove" },
      { id: "workspace", icon: "folder", name: "Projects directory", sub: "Folder where projects live" }
    ]
  },
  {
    label: "Catalogs & integrations",
    items: [
      { id: "connectors", icon: "external-link", name: "Connectors", sub: "GitHub, ClickUp, and more" },
      { id: "skills", icon: "sparkles", name: "Skills", sub: "Agent skill catalog" },
      { id: "workflows", icon: "workflow", name: "Workflows", sub: "Workflow definitions · step overrides" }
    ]
  },
  {
    label: "Daemon",
    items: [
      { id: "maintenance", icon: "activity", name: "Daemon jobs", sub: "Background jobs, backups, run history" }
    ]
  },
  {
    label: "Application",
    items: [
      { id: "appearance", icon: "sun", name: "Appearance", sub: "Theme" },
      { id: "about", icon: "settings", name: "About", sub: "Environment details" }
    ]
  }
];

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

function menuItem(id: SettingsSection): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.settings-menu [data-settings-section="${id}"]`);
}

export function SettingsMenu({
  active,
  onSelect
}: {
  active: SettingsSection;
  onSelect: (section: SettingsSection) => void;
}): VNode {
  return (
    <aside class="catalog-rail settings-menu" aria-label="Settings menu">
      {SECTION_GROUPS.map((group) => (
        <div class="catalog-group" key={group.label} role="group" aria-label={group.label}>
          <div class="catalog-group-head" aria-hidden="true">{group.label}</div>
          {group.items.map((item) => (
            <button
              key={item.id}
              type="button"
              class={`catalog-item settings-rail-item${active === item.id ? " is-selected" : ""}`}
              data-settings-section={item.id}
              aria-current={active === item.id ? "page" : undefined}
              onClick={() => onSelect(item.id)}
            >
              <span class="catalog-item-logo">
                <Icon name={item.icon} size={18} />
              </span>
              <span class="catalog-item-meta">
                <span class="catalog-item-name">{item.name}</span>
                <span class="catalog-item-sub">{item.sub}</span>
              </span>
            </button>
          ))}
        </div>
      ))}
    </aside>
  );
}

/** Shown only when the menu is stacked above the detail (≤1080px); returns focus to the item you came from. */
export function SettingsBackButton({ active }: { active: SettingsSection }): VNode {
  return (
    <button
      type="button"
      class="btn btn-sm btn-ghost settings-back-btn"
      onClick={() => {
        const item = menuItem(active);
        item?.focus();
        item?.scrollIntoView({ block: "nearest" });
      }}
    >
      <span aria-hidden="true">↑</span> Back to settings menu
    </button>
  );
}
