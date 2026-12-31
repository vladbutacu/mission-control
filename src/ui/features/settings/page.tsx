import { CatalogSession } from "@ui/shared/components/catalog-session.js";
import type { HarnessSettings } from "../../../core/settings.ts";
import { useEffect, useState } from "preact/hooks";
import { render } from "preact";
import { api } from "@ui/data/api.js";
import { $ } from "@ui/shell/dom.js";
import { AssistantSettings } from "./assistant.js";
import { AboutSettings } from "./about.js";
import { setTheme, ui } from "@ui/app/state.js";
import { toast } from "@ui/overlays/toast.js";
import { ConnectorsPanel } from "@ui/features/connectors/page.js";
import { SkillsPanel } from "@ui/features/skills/page.js";
import { WorkflowsPanel } from "@ui/features/workflows/page.js";
import { MaintenancePanel } from "@ui/features/system/page.js";
import { AgentDefaults } from "./agents/defaults.js";
import { ToolsAndModels } from "./agents/tools-models.js";
import { MacosSettings } from "./macos.js";
import { AppearanceSection } from "./appearance-section.js";
import { SettingsRail } from "./chrome.js";
import { PluginsPanel } from "./plugins.js";
import { DirectorySection, RepositoriesSection } from "./projects-section.js";
import { CATALOG_TABS, locateSection } from "./sections.js";

const catalogSession = new Map<string, unknown>();

const DEFAULT_SETTINGS: HarnessSettings = {
  defaultAgent: "grok",
  activityThresholds: { staleMs: 240_000, longRunMs: 1_200_000 },
  theme: "dark",
  projectsRoot: ""
};

function SettingsView({ pending }: { pending: boolean }) {
  const settings = ui.data?.settings ?? DEFAULT_SETTINGS;
  const where = locateSection(ui.settingsSection);
  const [theme, setThemeValue] = useState<HarnessSettings["theme"]>(settings.theme);
  const tab = where.tab;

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

  const current = where.section;
  const catalog = CATALOG_TABS.has(tab);

  return (
    <div class="view catalog-view settings-view">
      <SettingsRail active={ui.settingsSection} />
      <div class="settings-main">
        <div class={`settings-body${catalog ? " settings-body-catalog" : ""}`}>
          {pending ? <div role="status" aria-busy="true" aria-label="Preparing settings" /> : catalog ? (
            <main class="catalog-detail settings-detail-system">
              <div class="catalog-detail-inner settings-system-inner">
                {tab === "connectors" ? <ConnectorsPanel /> : null}
                {tab === "skills" ? <SkillsPanel /> : null}
                {tab === "workflows" ? <WorkflowsPanel /> : null}
              </div>
            </main>
          ) : (
            <main class="settings-page">
              {tab === "agents" && current === "assistant" ? <AssistantSettings /> : null}
              {tab === "agents" && current === "defaults" ? <AgentDefaults settings={settings} applyPatch={applyPatch} /> : null}
              {tab === "agents" && current === "tools" ? <ToolsAndModels /> : null}
              {tab === "projects" && current === "repositories" ? <RepositoriesSection /> : null}
              {tab === "projects" && current === "directory" ? <DirectorySection settings={settings} applyPatch={applyPatch} /> : null}
              {tab === "plugins" ? <PluginsPanel /> : null}
              {tab === "system" && current === "jobs" ? <MaintenancePanel /> : null}
              {tab === "system" && current === "appearance" ? (
                <AppearanceSection theme={theme} onChange={(next) => { setThemeValue(next); void applyPatch({ theme: next }); }} />
              ) : null}
              {tab === "system" && current === "macos" ? <MacosSettings /> : null}
              {tab === "system" && current === "about" ? <AboutSettings root={ui.data?.root ?? ""} /> : null}
            </main>
          )}
        </div>
      </div>
    </div>
  );
}

export function renderSettingsView(pending = false): void {
  const root = $("#viewContent");
  if (!root) return;
  render(<CatalogSession.Provider value={catalogSession}><SettingsView pending={pending} /></CatalogSession.Provider>, root);
}
