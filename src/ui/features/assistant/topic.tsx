import type { ComponentChildren } from "preact";
import { icon } from "@ui/shell/icons.js";

export function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" class="ic" dangerouslySetInnerHTML={{ __html: icon(name, 17) }} />;
}

type InboxProps = { count: number; onClick: () => void };

export function InboxButton({ count, selected, onClick }: { count: number | undefined; selected: boolean; onClick: () => void }) {
  return <>
    <button aria-label="Inbox" aria-describedby="inboxOpenCount" aria-pressed={selected} onClick={onClick}>
      <Icon name="inbox" />Inbox {count !== undefined && <span class="count" aria-hidden="true">{count}</span>}
    </button>
    <span id="inboxOpenCount" hidden>{count === undefined ? "Count unavailable" : count + (count === 1 ? " open item" : " open items")}</span>
  </>;
}

export function BackToInbox({ count, onClick }: InboxProps) {
  return <button class="back" aria-label="Back to Inbox" aria-describedby="inboxOpenCount" onClick={onClick}>
    <Icon name="arrow-left" />Back to Inbox <small>{count} open</small>
  </button>;
}

export function BriefLink({ label, count, onClick }: InboxProps & { label: string }) {
  return <div class="brief-route">
    <button class="suggestion" aria-describedby="briefDestination" onClick={onClick}>
      {label} <Icon name="chevron-right" />
    </button>
    <small id="briefDestination">Inbox · {count} open</small>
  </div>;
}

export function Summary({ children, heading = "Sources", reasoning }: {
  children: ComponentChildren; heading?: string; reasoning?: ComponentChildren;
}) {
  return <>
    <h2 class="summary-label">Sam’s summary</h2>
    <p class="recommend">{children}</p>
    {reasoning}
    <h2 class="source-label">{heading}</h2>
  </>;
}

export function Sun() {
  return <svg class="sun" aria-hidden="true" viewBox="0 0 64 64">
    <g stroke="#ffa960" strokeWidth="3.1" strokeLinecap="round">
      {Array.from({ length: 24 }, (_, i) =>
        <path key={i} d={i % 2 ? "M32 19L32 7" : "M32 19L32 2"} transform={`rotate(${i * 15} 32 32)`} />)}
    </g>
    <circle cx="32" cy="32" r="8" fill="#ffb167" />
  </svg>;
}
