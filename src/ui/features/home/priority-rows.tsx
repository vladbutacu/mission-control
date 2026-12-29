import type { ComponentChildren } from "preact";
import { QueuePriorityControls } from "./priority-controls.js";
import { prioritize, type PriorityItem } from "./priorities.js";

export function PriorityRows<T>({ section, title, entries, identify, label, render }: {
  section: string;
  title: string;
  entries: T[];
  identify: (entry: T) => PriorityItem;
  label: (entry: T) => string;
  render: (entry: T) => ComponentChildren;
}) {
  const rows = entries.map(entry => ({ entry, ...identify(entry) }));
  const ordered = prioritize(section, rows);
  return <>{ordered.map(row => {
    const item = row;
    return <div key={JSON.stringify([row.projectId, row.id])}>
      {render(row.entry)}
      <QueuePriorityControls id={section} title={title} item={item} label={label(row.entry)} items={ordered} />
    </div>;
  })}</>;
}
