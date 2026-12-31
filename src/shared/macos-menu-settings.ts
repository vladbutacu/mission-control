import type { MacShortcuts } from "./macos-menu-shortcuts.ts";

export interface MacMenuStatus {
  available: boolean;
  enabled: boolean;
  running: boolean;
  reason?: string;
  shortcuts?: MacShortcuts;
  shortcutsInitializing?: boolean;
}
export type MacMenuAction = "enable" | "disable" | "start";
