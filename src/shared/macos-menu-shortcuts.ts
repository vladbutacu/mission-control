export type MacShortcut = 0 | 1 | 2 | 3;
export type MacShortcutAction = "sam" | "decisions";
export type MacShortcuts = Record<MacShortcutAction, MacShortcut>;
export interface MacShortcutChange { shortcut: MacShortcutAction; value: MacShortcut; expected: MacShortcut }

function isShortcut(value: unknown): value is MacShortcut {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3;
}

export function isShortcutChange(value: unknown): value is MacShortcutChange {
  if (!value || typeof value !== "object") return false;
  const change = value as Record<string, unknown>;
  return (change["shortcut"] === "sam" || change["shortcut"] === "decisions") &&
    isShortcut(change["value"]) && isShortcut(change["expected"]);
}

export function isMacShortcuts(value: unknown): value is MacShortcuts {
  if (!value || typeof value !== "object") return false;
  const shortcuts = value as Record<string, unknown>;
  return isShortcut(shortcuts["sam"]) && isShortcut(shortcuts["decisions"]);
}
