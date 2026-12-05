import { missionControlLogo } from "@ui/shared/brand.js";
import type { ComponentChildren } from "preact";

export function AgentOption({ value, disabled, children }: {
  value: string;
  disabled?: boolean;
  children: ComponentChildren;
}) {
  return (
    <option value={value} disabled={disabled}>
      {value === "mission-control" ? (
        <img class="agent-option-mark" src={missionControlLogo} alt="" width="20" height="20" />
      ) : null}
      {children}
    </option>
  );
}
