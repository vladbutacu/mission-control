import type { ViewerSnapshot } from "../../../../assistant/service/protocol.ts";
import { Icon } from "../topic.js";
import type { Coverage as Status } from "../../../../assistant/service/google-batch.ts";

const time = new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
});

export function SourceTime({ value }: { value: string }) {
  return <time dateTime={value}>{time.format(new Date(value))}</time>;
}

export function calendarStatus(snapshot: ViewerSnapshot) {
  return snapshot.coverage?.find(row => row.resource !== "mailbox");
}

function Checked({ row }: { row: Status }) {
  return <small>{row.through ? <>{row.gap ? "Updates may be missing after " : "Checked through "}
    <SourceTime value={row.through} /></> : "Waiting for the first complete sync."}</small>;
}

function Progress({ rows, gap }: { rows: Status[]; gap: string }) {
  const missing = rows.filter(row => row.gap);
  const current = missing.length ? missing : rows;
  const title = current.length > 1 ? "Gmail and Calendar" : current[0]!.resource === "mailbox" ? "Gmail" : "Calendar";
  const earliest = current.reduce((a, b) => (a.through ?? "") <= (b.through ?? "") ? a : b);
  return <>
    <b>{title}{missing.length === 1 ? " is incomplete" : missing.length ? " are incomplete" : ""} · Sample data</b>
    <Checked row={earliest} />
    {gap && !missing.length && <small>{gap}</small>}
  </>;
}

export function Coverage({ health, sources, coverage }: ViewerSnapshot) {
  const lost = sources?.some(source => source.google?.reauthorize);
  const gap = health.mode === "blocked" ? "Some updates couldn’t be read" : "";
  const updated = health.lastSuccess === null ? "" :
    " · Updated " + new Date(health.lastSuccess).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  return <div class="monitor" role="status"><Icon name="activity" /><span>
    {lost ? <>
      <b>Simulated Google access ended</b>
      <small>{gap && gap + ". "}Reconnect in Chat under Manage sources.</small>
    </> : coverage?.length ? <Progress rows={coverage} gap={gap} /> : <>
      <b>{gap || "Sample data only"}</b>
      <small>No live sources connected{updated}</small>
    </>}
  </span></div>;
}
