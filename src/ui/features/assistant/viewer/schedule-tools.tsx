import type { ComponentChildren } from "preact";
import { useRef } from "preact/hooks";
import { EditRow } from "../../../shared/components/edit-row.js";
import { Icon } from "../topic.js";

export function ScheduleTools({ label, busy, onOpen, children, revision }: {
  label: string; busy: boolean; onOpen: () => void; children: ComponentChildren; revision?: number;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  return <div class="schedule-tools">
    <EditRow label={label} value="Edit" disabled={busy} onOpen={() => {
      if (menu.current) menu.current.open = false;
      onOpen();
    }} />
    <details ref={menu} key={revision ?? 1} onKeyDown={event => {
      if (event.key === "Escape") {
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }
    }}>
      <summary aria-label={`More ${label} actions`}><Icon name="more-horizontal" /></summary>
      {children}
    </details>
  </div>;
}
