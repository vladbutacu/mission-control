import type { VNode } from "preact";
import type { HarnessSettings } from "../../../core/settings.ts";
import { SettingsBlock } from "./chrome.js";

const THEME_OPTIONS = ["dark", "light"] as const;

/** System → Appearance. The theme switch applies on the spot: two options with a visible effect. */
export function AppearanceSection({ theme, onChange }: {
  theme: HarnessSettings["theme"];
  onChange: (theme: HarnessSettings["theme"]) => void;
}): VNode {
  return (
    <SettingsBlock title="Appearance">
      <div class="settings-static-row">
        <span class="settings-rowbtn-copy">
          <span class="settings-rowbtn-label">Color theme</span>
          <span class="settings-rowbtn-desc">Choose between dark and light interface themes.</span>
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
    </SettingsBlock>
  );
}
