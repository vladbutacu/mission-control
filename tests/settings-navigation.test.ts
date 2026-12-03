import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SECTION_GROUPS, SettingsBackButton, SettingsMenu } from "../src/ui/features/settings/menu.tsx";

const OLD_IDS = [
  "agents", "monitoring", "projects", "workspace", "connectors",
  "skills", "workflows", "maintenance", "appearance", "about"
];
const items = SECTION_GROUPS.flatMap((group) => group.items.map((item) => ({ ...item, group: group.label })));

describe("settings navigation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lands each walkthrough task on its destination by label", () => {
    const tasks: Array<[string, string, string]> = [
      ["change the default agent", "agents", "Agents"],
      ["adjust a stall warning", "monitoring", "Run warnings"],
      ["change the projects directory", "workspace", "Projects directory"],
      ["configure a connector", "connectors", "Connectors"],
      ["inspect daemon jobs", "maintenance", "Daemon jobs"]
    ];
    for (const [, id, name] of tasks) {
      expect(items.find((item) => item.name === name)?.id).toBe(id);
    }
  });

  it("keeps every old destination id, one home each, with unique labels", () => {
    expect(items.map((item) => item.id).sort()).toEqual([...OLD_IDS].sort());
    expect(new Set(items.map((item) => item.name)).size).toBe(items.length);
    const groups = SECTION_GROUPS.map((group) => group.label);
    expect(new Set(groups).size).toBe(groups.length);
    // No group shares a name with an item, and "System" no longer mixes four jobs.
    expect(groups.filter((label) => items.some((item) => item.name === label))).toEqual([]);
    expect(groups).not.toContain("System");
    expect(groups).not.toContain("Workspace");
  });

  it("marks exactly the selected destination with aria-current=page", () => {
    for (const { id } of items) {
      const html = renderToString(h(SettingsMenu, { active: id as never, onSelect: () => {} }));
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
      expect(html).toMatch(new RegExp(`aria-current="page"[^>]*data-settings-section="${id}"|data-settings-section="${id}"[^>]*aria-current="page"`));
    }
  });

  it("back-to-menu moves focus to the selected menu item", () => {
    const focus = vi.fn();
    const scrollIntoView = vi.fn();
    const querySelector = vi.fn(() => ({ focus, scrollIntoView }));
    vi.stubGlobal("document", { querySelector });
    const vnode = SettingsBackButton({ active: "workspace" });
    (vnode.props as unknown as { onClick: () => void }).onClick();
    expect(querySelector).toHaveBeenCalledWith('.settings-menu [data-settings-section="workspace"]');
    expect(focus).toHaveBeenCalledOnce();
  });

  it("deep-links every section id through the router", async () => {
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() });
    vi.stubGlobal("document", { documentElement: { setAttribute: vi.fn() } });
    const hash = { value: "#/home" };
    vi.stubGlobal("window", {
      location: { get hash() { return hash.value; }, set hash(next: string) { hash.value = next; } },
      addEventListener: vi.fn()
    });
    vi.resetModules();
    const router = await import("../src/ui/app/router.ts");
    const state = await import("../src/ui/app/state.ts");
    for (const id of OLD_IDS) {
      hash.value = `#/settings?section=${id}`;
      router.parseHash();
      expect(state.ui.view).toBe("settings");
      expect(state.ui.settingsSection).toBe(id);
    }
  });

  it("styles the stacked-only back button and a visible focus ring", async () => {
    const css = await readFile(path.join(process.cwd(), "src/ui/styles/settings.css"), "utf8");
    expect(css).toMatch(/\.settings-back-btn \{[^}]*display:\s*none/s);
    expect(css).toMatch(/@media \(max-width: 1080px\)\s*\{\s*\.settings-back-btn \{[^}]*display:\s*inline-flex/s);
    expect(css).toMatch(/\.settings-rail-item:focus-visible[^{]*\{[^}]*box-shadow/s);
  });
});
