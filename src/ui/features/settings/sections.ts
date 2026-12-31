import type { SettingsSection } from "@ui/app/state.js";

export type SettingsTabId = "agents" | "workflows" | "skills" | "plugins" | "connectors" | "projects" | "system";

/**
 * Settings tabs, in visual (and tab) order. `route` is the existing section id a tab link opens,
 * so routes, app state and scripts/mobile-overflow-audit.mjs keep working unchanged.
 */
export const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTabId; label: string; route: SettingsSection }> = [
  { id: "agents", label: "Agents", route: "agents" },
  { id: "workflows", label: "Workflows", route: "workflows" },
  { id: "skills", label: "Skills", route: "skills" },
  { id: "plugins", label: "Plugins", route: "plugins" },
  { id: "connectors", label: "Connectors", route: "connectors" },
  { id: "projects", label: "Projects", route: "projects" },
  { id: "system", label: "System", route: "maintenance" }
];

/** Sections inside a tab (pills under the tab bar). Tabs without an entry have a single view. */
export const TAB_SECTIONS = {
  agents: [
    { id: "assistant", label: "Assistant", route: "assistant" },
    { id: "defaults", label: "Defaults & exceptions", route: "agents" },
    { id: "tools", label: "Tools & models", route: "tools" }
  ],
  projects: [
    { id: "repositories", label: "Repositories", route: "projects" },
    { id: "directory", label: "Projects directory", route: "workspace" }
  ],
  system: [
    { id: "jobs", label: "Maintenance", route: "maintenance" },
    { id: "appearance", label: "Appearance", route: "appearance" },
    { id: "macos", label: "macOS", route: "macos" },
    { id: "about", label: "About", route: "about" }
  ]
} as const satisfies Partial<Record<SettingsTabId, ReadonlyArray<{ id: string; label: string; route: SettingsSection }>>>;

/** The Settings rail, in order. One level: each item opens one page. */
export const RAIL_GROUPS: ReadonlyArray<{ label: string; items: ReadonlyArray<{ route: SettingsSection; label: string }> }> = [
  { label: "Agents", items: [{ route: "agents", label: "Defaults" }, { route: "tools", label: "Tools & models" }, { route: "assistant", label: "Assistant" }] },
  {
    label: "Library",
    items: [
      { route: "workflows", label: "Workflows" }, { route: "skills", label: "Skills" },
      { route: "plugins", label: "Plugins" }, { route: "connectors", label: "Connectors" }
    ]
  },
  { label: "Workspace", items: [{ route: "projects", label: "Repositories" }, { route: "workspace", label: "Projects directory" }] },
  {
    label: "System",
    items: [{ route: "maintenance", label: "Maintenance" }, { route: "appearance", label: "Appearance" }, { route: "macos", label: "macOS" }, { route: "about", label: "About" }]
  }
];

export type SettingsLocation = { tab: SettingsTabId; section: string };

/** Where each existing section id lives now. Every old id stays reachable. */
const LOCATIONS: Record<SettingsSection, SettingsLocation> = {
  assistant: { tab: "agents", section: "assistant" },
  agents: { tab: "agents", section: "defaults" },
  tools: { tab: "agents", section: "tools" },
  monitoring: { tab: "agents", section: "defaults" },
  projects: { tab: "projects", section: "repositories" },
  workspace: { tab: "projects", section: "directory" },
  connectors: { tab: "connectors", section: "" },
  skills: { tab: "skills", section: "" },
  plugins: { tab: "plugins", section: "" },
  workflows: { tab: "workflows", section: "" },
  maintenance: { tab: "system", section: "jobs" },
  appearance: { tab: "system", section: "appearance" },
  macos: { tab: "system", section: "macos" },
  about: { tab: "system", section: "about" }
};

export function locateSection(section: SettingsSection): SettingsLocation {
  return LOCATIONS[section];
}

export function settingsHref(section: SettingsSection): string {
  return `#/settings?section=${section}`;
}

/** Tabs whose body is a catalog pane that fills the canvas. */
export const CATALOG_TABS = new Set<SettingsTabId>(["workflows", "skills", "connectors"]);

/** Page title for the section on screen: the label of the rail item that opens it. */
export function railLabel(section: SettingsSection): string {
  const where = LOCATIONS[section];
  for (const group of RAIL_GROUPS) {
    for (const item of group.items) {
      const there = LOCATIONS[item.route];
      if (there.tab === where.tab && there.section === where.section) return item.label;
    }
  }
  return "Settings";
}
