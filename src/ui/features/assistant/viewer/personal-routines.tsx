import { checkPurpose } from "../../../../assistant/personal/routine-time.ts";
import { ScheduleTime } from "./schedule-time.js";
import { ScheduleTools } from "./schedule-tools.js";
import { useState } from "preact/hooks";
import type { PersonalAction, PersonalProposal, PersonalRoutine } from "../../../../assistant/personal/contract.ts";

export function ReminderTime({ due, timeZone }: { due: number; timeZone: string }) {
  const format = new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: "medium", timeStyle: "long" });
  const label = format.format(due);
  return <time dateTime={new Date(due).toISOString()}>{label}{!label.endsWith(timeZone) && " · " + timeZone}</time>;
}

function interval(minutes: number) {
  const hours = minutes / 60;
  if (hours === 24) return "Daily";
  if (hours === 1) return "Hourly";
  if (Number.isInteger(hours)) return `Every ${hours} hours`;
  return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
}

type Proposal = Extract<PersonalProposal, { kind: "routine" }>;

export function RoutineReview({ proposal, timeZone }: { proposal: Proposal; timeZone: string }) {
  return <>
    <b>{proposal.renew ? "Renew recurring check" : proposal.replace ? "Update recurring check" : "Recurring check"} · {interval(proposal.minutes)}</b>
    {proposal.text !== checkPurpose && <small>{checkPurpose}</small>}
    {proposal.prior?.text && <small>Previous title · {proposal.prior.text}</small>}
    {proposal.prior && <small>Was {interval(proposal.prior.minutes).toLowerCase()} · {proposal.prior.state === "paused"
      ? proposal.renew ? "Resumes on renewal" : "Stays paused" : "Active"}</small>}
    {proposal.next !== null && <small>{proposal.replace ? "Next run" : "First run"} · <ReminderTime due={proposal.next} timeZone={timeZone} /></small>}
    <small>Counts only in Sam. No alerts.</small>
    <small>{proposal.replace && !proposal.renew ? "Existing approval limits still apply. " : ""}Stops after 60 checks or 30 days, whichever comes first.</small>
    <small>Expires · <ReminderTime due={proposal.expires} timeZone={timeZone} /></small>
  </>;
}

type Props = { edit: () => void; row: PersonalRoutine; timeZone: string; act: PersonalAction | undefined };

export function Routine({ row, timeZone, act, edit }: Props) {
  const [confirming, confirm] = useState(false);
  const [busy, wait] = useState(false);
  const [failed, fail] = useState(false);
  const paused = row.state === "paused";
  async function change(operation: "pause" | "resume" | "renew" | "remove-routine") {
    if (!act || busy) return;
    wait(true);
    fail(false);
    try {
      await act(operation, row.ref);
      confirm(false);
    } catch {
      fail(true);
    } finally {
      wait(false);
    }
  }
  function stamp(due: number) {
    return <ScheduleTime due={due} timeZone={timeZone} profileZone={timeZone} />;
  }
  return <article class="personal-routine">
    <div>
      <b>{row.text}</b>
      {row.text !== checkPurpose && <small>{checkPurpose}</small>}
      <small>{interval(row.minutes)}{paused && " · Paused"}{row.renewal && " · Renewal required"}</small>
      {row.next !== null && !paused && <small>Next run · {stamp(row.next)}</small>}
      <small>{row.lastRun === undefined ? "No runs yet" : <>Last run · {stamp(row.lastRun)}</>}</small>
    </div>
    {act && <ScheduleTools label="recurring check" busy={busy} onOpen={edit}>
      {confirming ? <>
        <button disabled={busy} class="remove-check" onClick={() => void change("remove-routine")}>Remove check</button>
        <button disabled={busy} onClick={() => confirm(false)}>Cancel</button>
      </> : <>
        {row.renewal ? <button disabled={busy} onClick={() => void change("renew")}>Review renewal</button> :
          <button disabled={busy} onClick={() => void change(paused ? "resume" : "pause")}>{paused ? "Resume" : "Pause"}</button>}
        <button disabled={busy} onClick={() => confirm(true)}>Remove</button>
      </>}
    </ScheduleTools>}
    {failed && <small role="alert">Couldn’t update the check. Try again.</small>}
    <details>
      <summary>History</summary>
      <small>Approval expires · {stamp(row.expires)}</small>
      {row.history.map(entry => <p key={entry.at}>
        {entry.description}
        <small>{stamp(entry.at)}</small>
      </p>)}
    </details>
  </article>;
}
