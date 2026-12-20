import type { ViewerSnapshot } from "../../../../assistant/service/protocol.ts";
import type { CheckControl } from "./session.js";
import { Choices, Stamp } from "./checks.js";

type Notices = ViewerSnapshot["notices"];
const status = {
  queued: "Waiting for a visible window", suppressed: "On hold", attempted: "Trying this device",
  received: "Received by browser", presented: "Shown", acknowledged: "Opened",
  uncertain: "Display unconfirmed", expired: "Missed", withdrawn: "Cancelled",
};

export function NoticeLog({ notices }: { notices: Notices }) {
  const events = notices?.filter(row => !row.title).sort((a, b) => b.from - a.from);
  if (!events?.length) return null;
  const missed = events.filter(row => row.state === "expired").length;
  const unknown = events.filter(row => row.state === "uncertain").length;
  return <details class="notice-log">
    <summary>Reminders{missed > 0 && " · " + missed + " missed"}{unknown > 0 && " · " + unknown + " unconfirmed"}</summary>
    {events.some(row => row.permission === "denied") && <small>Browser notifications blocked. Only this open view can show reminders.</small>}
    {events.map(row => <div key={row.ref}>
      <strong>{status[row.state]}</strong> · <Stamp at={row.from} />
      {row.historyLabel && <p>{row.historyLabel}</p>}
      {row.state === "expired" && <small>No visible client confirmed display in time.</small>}
    </div>)}
  </details>;
}

export function Reminders({ notices, checks }: {
  notices: Notices; checks: CheckControl | undefined;
}) {
  const future = notices?.filter(row => row.title && row.account).sort((a, b) => a.from - b.from);
  if (!future?.length) return null;
  return <section class="review-plan">
    <h3>Reminders</h3>
    {future.map(row => <div key={row.ref}>
      <p>{row.title}</p>
      <small><Stamp at={row.from} /> · {row.state === "suppressed" ? "Paused" : "Once"}</small>
      {row.manage && <Choices title={row.title!} target={row.manage} account={row.account!}
        actions={["stopReminder"]} label="Manage reminder" control={checks} />}
    </div>)}
  </section>;
}
