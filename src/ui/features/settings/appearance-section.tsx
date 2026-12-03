import type { VNode } from "preact";
import type { HarnessSettings } from "../../../core/settings.ts";
import { EditRowList } from "@ui/shared/components/edit-row.js";

const THEME_OPTIONS = ["dark", "light"] as const;

/** System → Appearance. The theme switch applies on the spot: two options with a visible effect. */
export function AppearanceSection({ theme, onChange }: {
  theme: HarnessSettings["theme"];
  onChange: (theme: HarnessSettings["theme"]) => void;
}): VNode {
  return (
    <EditRowList title="Appearance">
      <div class="edit-row is-static">
        <span class="edit-row-main">
          <span class="edit-row-label">Color theme</span>
          <span class="edit-row-hint">Choose between dark and light interface themes.</span>
        </span>
        <div class="settings-segmented" role="group" aria-label="Theme">
          {THEME_OPTIONS.map((option) => (
            <label key={option} class={`settings-segment${theme === option ? " is-active" : ""}`}>
              <input type="radio" name="theme" value={option} checked={theme === option} onChange={() => onChange(option)} />
              <span>{option === "dark" ? "Dark" : "Light"}</span>
            </label>
          ))}
        </div>
      </div>
    </EditRowList>
  );
}
