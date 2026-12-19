import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsRail } from "../src/ui/features/settings/chrome.tsx";
import { CATALOG_TABS, locateSection, RAIL_GROUPS, railLabel, SETTINGS_TABS, settingsHref, TAB_SECTIONS } from "../src/ui/features/settings/sections.ts";

const OLD_IDS = [
  "agents", "tools", "monitoring", "projects", "workspace", "connectors",
  "skills", "workflows", "maintenance", "appearance", "about", "plugins", "assistant"
] as const;

function stubBrowser(): { hash: { value: string } } {
  const hash = { value: "#/home" };
  vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() });
  vi.stubGlobal("document", { documentElement: { setAttribute: vi.fn() } });
  vi.stubGlobal("window", {
    location: { get hash() { return hash.value; }, set hash(next: string) { hash.value = next; } },
    addEventListener: vi.fn()
  });
  vi.resetModules();
  return { hash };
}

describe("settings navigation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps every old section id reachable and places it in a real tab and section", () => {
    for (const id of OLD_IDS) {
      const { tab, section } = locateSection(id);
      expect(SETTINGS_TABS.some((entry) => entry.id === tab), id).toBe(true);
      const sections = (TAB_SECTIONS as Record<string, ReadonlyArray<{ id: string }>>)[tab];
      if (sections) expect(sections.some((entry) => entry.id === section), id).toBe(true);
      else expect(section).toBe("");
    }
  });

  it("lands each walkthrough task on its tab by label", () => {
    expect(locateSection("agents")).toEqual({ tab: "agents", section: "defaults" });      // change the default agent
    expect(locateSection("tools")).toEqual({ tab: "agents", section: "tools" });          // pick a model for a tool
    expect(locateSection("monitoring")).toEqual({ tab: "agents", section: "defaults" });  // adjust a stall warning
    expect(locateSection("workspace")).toEqual({ tab: "projects", section: "directory" }); // change the projects directory
    expect(locateSection("connectors").tab).toBe("connectors");                            // configure a connector
    expect(locateSection("maintenance")).toEqual({ tab: "system", section: "jobs" });      // inspect daemon jobs
    expect(SETTINGS_TABS.map((tab) => tab.label)).toEqual(
      ["Agents", "Workflows", "Skills", "Plugins", "Connectors", "Projects", "System"]
    );
  });

  it("keeps Repositories and Projects directory apart, and no section shares a tab's name", () => {
    expect(locateSection("projects").section).not.toBe(locateSection("workspace").section);
    const labels = Object.values(TAB_SECTIONS).flat().map((entry) => entry.label);
    expect(new Set(labels).size).toBe(labels.length);
    const tabLabels = new Set(SETTINGS_TABS.map((tab) => tab.label));
    expect(labels.filter((label) => tabLabels.has(label))).toEqual([]);
    expect(CATALOG_TABS).toEqual(new Set(["workflows", "skills", "connectors"]));
  });

  it("lists every page once in the rail, and no label repeats", () => {
    const items = RAIL_GROUPS.flatMap((group) => group.items);
    const pages = items.map((item) => JSON.stringify(locateSection(item.route)));
    expect(new Set(pages).size).toBe(pages.length);
    for (const id of OLD_IDS) {
      const there = JSON.stringify(locateSection(id));
      expect(pages, id).toContain(there);
    }
    const labels = items.map((item) => item.label);
    expect(new Set(labels).size).toBe(labels.length);
    expect(RAIL_GROUPS.map((group) => group.label)).toEqual(["Agents", "Library", "Workspace", "System"]);
  });

  it("marks exactly the page on screen with aria-current=page and titles it from the rail", () => {
    for (const item of RAIL_GROUPS.flatMap((group) => group.items)) {
      const html = renderToString(h(SettingsRail, { active: item.route }));
      expect(html.match(/aria-current="page"/g), item.route).toHaveLength(1);
      expect(html).toContain(`href="${settingsHref(item.route)}"`);
      expect(railLabel(item.route)).toBe(item.label);
    }
    const tools = renderToString(h(SettingsRail, { active: "tools" }));
    expect(tools).toMatch(/aria-current="page"[^>]*>Tools &amp; models<\/a>/);
    expect(railLabel("monitoring")).toBe("Defaults");
  });

  it("opens every section id from its URL", async () => {
    const { hash } = stubBrowser();
    const router = await import("../src/ui/app/router.ts");
    const state = await import("../src/ui/app/state.ts");
    for (const id of OLD_IDS) {
      hash.value = `#/settings?section=${id}`;
      router.parseHash();
      expect(state.ui.view).toBe("settings");
      expect(state.ui.settingsSection).toBe(id);
    }
    hash.value = "#/maintenance";
    router.parseHash();
    expect(state.ui.settingsSection).toBe("maintenance");
  });

  it("every tab link resolves back to the tab it opens", () => {
    for (const tab of SETTINGS_TABS) expect(locateSection(tab.route).tab).toBe(tab.id);
  });
});
