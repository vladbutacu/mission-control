import type { HarnessSettings } from "../../../core/settings.ts";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { render } from "preact";
import { api } from "@ui/data/api.js";
import { $ } from "@ui/shell/dom.js";
import { icon } from "@ui/shell/icons.js";
import { AboutSettings } from "./about.js";
import { setTheme, ui, type SettingsSection } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { toast } from "@ui/overlays/toast.js";
import { DefaultAgentSelect } from "./agents/section.js";
import { AgentConfigSection } from "./agents/config-section.js";
import { ConnectorsPanel } from "@ui/features/connectors/page.js";
import { SkillsPanel } from "@ui/features/skills/page.js";
import { WorkflowsPanel } from "@ui/features/workflows/page.js";
import { MaintenancePanel } from "@ui/features/system/page.js";
import { ProjectsSection } from "./projects-section.js";
import { SettingsMenu, SettingsBackButton, SYSTEM_SECTIONS } from "./menu.js";

const THEME_OPTIONS = ["dark", "light"] as const;

const DEFAULT_SETTINGS: HarnessSettings = {
  defaultAgent: "grok",
  activityThresholds: { staleMs: 240_000, longRunMs: 1_200_000 },
  theme: "dark",
  projectsRoot: ""
};

function minutesFromMs(ms: number): number {
  return Math.round(ms / 60_000);
}

function msFromMinutes(minutes: number): number {
  return Math.max(1, Math.floor(minutes)) * 60_000;
}

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

function SettingsRow({
  label,
  description,
  children
}: {
  label: string;
  description: string;
  children: ComponentChildren;
}) {
  return (
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-label">{label}</div>
        <div class="settings-row-desc">{description}</div>
      </div>
      <div class="settings-row-control">{children}</div>
    </div>
  );
}

function SettingsView() {
  const settings = ui.data?.settings ?? DEFAULT_SETTINGS;
  const [activeSection, setActiveSection] = useState<SettingsSection>(ui.settingsSection);
  const [theme, setThemeValue] = useState<HarnessSettings["theme"]>(settings.theme);
  const systemSection = SYSTEM_SECTIONS.has(activeSection);

  useEffect(() => {
    setActiveSection(ui.settingsSection);
  }, [ui.settingsSection]);

  useEffect(() => {
    setThemeValue(settings.theme);
  }, [settings.theme]);

  function selectSection(section: SettingsSection): void {
    setActiveSection(section);
    navigate("settings", null, { settingsSection: section });
  }

  async function applyPatch(patch: Partial<HarnessSettings>, silent = true): Promise<void> {
    const updated = await api<HarnessSettings>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(patch)
    });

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

  async function handleThemeChange(nextTheme: HarnessSettings["theme"]): Promise<void> {
    setThemeValue(nextTheme);
    await applyPatch({ theme: nextTheme });
  }

  async function handlePickProjectsRoot(): Promise<void> {
    let pick: { path?: string; canceled?: boolean } | null;
    try {
      pick = await api<{ path?: string; canceled?: boolean }>("/api/projects/pick-folder", {
        method: "POST"
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not open the folder picker.", { tone: "error" });
      return;
    }
    if (!pick || pick.canceled || !pick.path) return;
    await applyPatch({ projectsRoot: pick.path }, false);
  }

  return (
    <div class="view catalog-view settings-view">
      <div class={`catalog-shell${systemSection ? " settings-shell-system" : ""}`}>
        <SettingsMenu active={activeSection} onSelect={selectSection} />

        <main class={`catalog-detail${systemSection ? " settings-detail-system" : ""}`}>
          <SettingsBackButton active={activeSection} />
          {systemSection ? (
            <div class="catalog-detail-inner settings-system-inner">
              {activeSection === "connectors" ? <ConnectorsPanel /> : null}
              {activeSection === "skills" ? <SkillsPanel /> : null}
              {activeSection === "workflows" ? <WorkflowsPanel /> : null}
              {activeSection === "maintenance" ? <MaintenancePanel /> : null}
            </div>
          ) : (
          <div class="catalog-detail-inner">
            <form onSubmit={(e) => e.preventDefault()}>
              {activeSection === "agents" && (
                <>
                  <div class="settings-group">
                    <SettingsRow
                      label="Default agent"
                      description="Inherited by AI operations and workflow steps that use the app default."
                    >
                      <DefaultAgentSelect settings={settings} applyPatch={applyPatch} />
                    </SettingsRow>
                  </div>
                  <AgentConfigSection />
                </>
              )}

              {activeSection === "projects" && <ProjectsSection />}

              {activeSection === "monitoring" && (
                <div class="settings-group">
                <SettingsRow
                  label="No-activity warning"
                  description="Minutes without agent output before the UI marks a running task as stale."
                >
                  <input
                    class="input settings-control"
                    type="number"
                    name="staleMinutes"
                    min={1}
                    step={1}
                    value={minutesFromMs(settings.activityThresholds.staleMs)}
                    onChange={(e) =>
                      void applyPatch({
                        activityThresholds: {
                          staleMs: msFromMinutes(Number((e.currentTarget as HTMLInputElement).value)),
                          longRunMs: settings.activityThresholds.longRunMs
                        }
                      })
                    }
                  />
                </SettingsRow>
                <SettingsRow
                  label="Long-running warning"
                  description="Minutes a single turn may run before the UI flags it as unusually long."
                >
                  <input
                    class="input settings-control"
                    type="number"
                    name="longRunMinutes"
                    min={2}
                    step={1}
                    value={minutesFromMs(settings.activityThresholds.longRunMs)}
                    onChange={(e) =>
                      void applyPatch({
                        activityThresholds: {
                          staleMs: settings.activityThresholds.staleMs,
                          longRunMs: msFromMinutes(Number((e.currentTarget as HTMLInputElement).value))
                        }
                      })
                    }
                  />
                </SettingsRow>
                </div>
              )}

              {activeSection === "appearance" && (
                <div class="settings-group">
                <SettingsRow label="Color theme" description="Choose between dark and light interface themes.">
                  <div class="settings-segmented" role="group" aria-label="Theme">
                    {THEME_OPTIONS.map((option) => (
                      <label
                        key={option}
                        class={`settings-segment${theme === option ? " is-active" : ""}`}
                      >
                        <input
                          type="radio"
                          name="theme"
                          value={option}
                          checked={theme === option}
                          onChange={() => void handleThemeChange(option)}
                        />
                        <span>{option === "dark" ? "Dark" : "Light"}</span>
                      </label>
                    ))}
                  </div>
                </SettingsRow>
                </div>
              )}

              {activeSection === "workspace" && (
                <div class="settings-group">
                <SettingsRow
                  label="Projects directory"
                  description="Folder where your projects live. Scanned when you type @ paths or rebuild the memory index."
                >
                  <div class="settings-control-row">
                    <input
                      class="input settings-control settings-control-wide"
                      name="projectsRoot"
                      value={settings.projectsRoot}
                      placeholder="~/repos"
                      onBlur={(e) => {
                        const trimmed = (e.currentTarget as HTMLInputElement).value.trim();
                        void applyPatch(trimmed ? { projectsRoot: trimmed } : {});
                      }}
                    />
                    <button
                      type="button"
                      class="btn btn-sm btn-ghost settings-browse-btn"
                      onClick={() => void handlePickProjectsRoot()}
                      title="Choose a folder"
                    >
                      <Icon name="folder" size={14} />
                      Browse…
                    </button>
                  </div>
                </SettingsRow>
                </div>
              )}

              {activeSection === "about" && <AboutSettings root={ui.data?.root ?? ""} />}
            </form>
          </div>
          )}
        </main>
      </div>
    </div>
  );
}

export function renderSettingsView(): void {
  const root = $("#viewContent");
  if (!root) return;
  render(<SettingsView />, root);
}
