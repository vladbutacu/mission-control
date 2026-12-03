import type { HarnessSettings } from "../../../core/settings.ts";
import { useEffect, useState } from "preact/hooks";
import { render } from "preact";
import { api } from "@ui/data/api.js";
import { $ } from "@ui/shell/dom.js";
import { AboutSettings } from "./about.js";
import { setTheme, ui } from "@ui/app/state.js";
import { toast } from "@ui/overlays/toast.js";
import { ConnectorsPanel } from "@ui/features/connectors/page.js";
import { SkillsPanel } from "@ui/features/skills/page.js";
import { WorkflowsPanel } from "@ui/features/workflows/page.js";
import { MaintenancePanel } from "@ui/features/system/page.js";
import { AgentDefaults } from "./agents/defaults.js";
import { ToolsAndModels } from "./agents/tools-models.js";
import { AppearanceSection } from "./appearance-section.js";
import { SettingsSectionPills, SettingsTabBar } from "./chrome.js";
import { DirectorySection, RepositoriesSection } from "./projects-section.js";
import { CATALOG_TABS, locateSection, TAB_SECTIONS, type SettingsTabId } from "./sections.js";

const DEFAULT_SETTINGS: HarnessSettings = {
  defaultAgent: "grok",
  activityThresholds: { staleMs: 240_000, longRunMs: 1_200_000 },
  theme: "dark",
  projectsRoot: ""
};

function firstSection(tab: SettingsTabId): string {
  const sections = (TAB_SECTIONS as Partial<Record<SettingsTabId, ReadonlyArray<{ id: string }>>>)[tab];
  return sections?.[0]?.id ?? "";
}

function SettingsView() {
  const settings = ui.data?.settings ?? DEFAULT_SETTINGS;
  const where = locateSection(ui.settingsSection);
  const [section, setSection] = useState(where.section);
  const [theme, setThemeValue] = useState<HarnessSettings["theme"]>(settings.theme);
  const tab = where.tab;

  // A new route (tab link, deep link, old section id) resets the section pill.
  useEffect(() => {
    setSection(locateSection(ui.settingsSection).section || firstSection(locateSection(ui.settingsSection).tab));
  }, [ui.settingsSection]);

  useEffect(() => {
    setThemeValue(settings.theme);
  }, [settings.theme]);

  async function applyPatch(patch: Partial<HarnessSettings>, silent = true): Promise<void> {
    const updated = await api<HarnessSettings>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) });
    if (!updated) {
      toast("Settings update failed.", { tone: "error" });
      return;
    }
    if (ui.data) {
      ui.data.settings = updated;
      ui.data.activityThresholds = updated.activityThresholds;
    }
    if (updated.theme) {
      setTheme(updated.theme);
      setThemeValue(updated.theme);
    }
    if (!silent) toast("Settings updated.", { tone: "success" });
    document.dispatchEvent(new CustomEvent("harness:refresh-render"));
  }

  const catalog = CATALOG_TABS.has(tab) || (tab === "system" && section === "jobs");
  const current = section || firstSection(tab);

  return (
    <div class="view catalog-view settings-view">
      <SettingsTabBar active={tab} />
      <SettingsSectionPills tab={tab} active={current} onSelect={setSection} />
      <div class={`settings-body${catalog ? " settings-body-catalog" : ""}`}>
        {catalog ? (
          <main class="catalog-detail settings-detail-system">
            <div class="catalog-detail-inner settings-system-inner">
              {tab === "connectors" ? <ConnectorsPanel /> : null}
              {tab === "skills" ? <SkillsPanel /> : null}
              {tab === "workflows" ? <WorkflowsPanel /> : null}
              {tab === "system" ? <MaintenancePanel /> : null}
            </div>
          </main>
        ) : (
          <main class="settings-page">
            {tab === "agents" && current === "defaults" ? <AgentDefaults settings={settings} applyPatch={applyPatch} /> : null}
            {tab === "agents" && current === "tools" ? <ToolsAndModels /> : null}
            {tab === "projects" && current === "repositories" ? <RepositoriesSection /> : null}
            {tab === "projects" && current === "directory" ? <DirectorySection settings={settings} applyPatch={applyPatch} /> : null}
            {tab === "system" && current === "appearance" ? (
              <AppearanceSection theme={theme} onChange={(next) => { setThemeValue(next); void applyPatch({ theme: next }); }} />
            ) : null}
            {tab === "system" && current === "about" ? <AboutSettings root={ui.data?.root ?? ""} /> : null}
          </main>
        )}
      </div>
    </div>
  );
}

export function renderSettingsView(): void {
  const root = $("#viewContent");
  if (!root) return;
  render(<SettingsView />, root);
}
