import type { ComponentChildren } from "preact";

export function AgentOption({ value, disabled, children }: {
  value: string;
  disabled?: boolean;
  children: ComponentChildren;
}) {
  return (
    <option value={value} disabled={disabled}>
      {children}
    </option>
  );
}
