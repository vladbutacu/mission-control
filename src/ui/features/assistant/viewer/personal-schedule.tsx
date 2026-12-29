import type { BriefingControl } from "../../../../shared/assistant-briefing.ts";
import { EngineeringBriefing } from "./engineering-briefing.js";
import { ScheduleTools } from "./schedule-tools.js";
import { RoutineEditor } from "./routine-editor.js";
import { ReminderEditor } from "./reminder-editor.js";
import { ScheduleTime } from "./schedule-time.js";
import "./schedule-editor.css";
import { Routine } from "./personal-routines.js";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { PersonalAction, PersonalProfile, PersonalReminder, PersonalRoutine } from "../../../../assistant/personal/contract.ts";

const states = {
  scheduled: "Scheduled", due: "Due", quiet: "Quiet hours",
  "handed-off": "Sent to macOS", missed: "Missed", shown: "Shown", acknowledged: "Acknowledged",
};

type Props = {
  open?: ((ref?: string) => void) | undefined;
  request?: string;
  consume?: () => void;
  briefings?: BriefingControl | undefined;
  profile: PersonalProfile;
  target?: string;
  act: PersonalAction | undefined;
};

export function PersonalSchedule({ open: openPage, briefings, request, consume, profile, target, act }: Props) {
  const selected = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (target) selected.current?.focus(); }, [target]);
  const [editing, edit] = useState<PersonalReminder>();
  const [routine, selectRoutine] = useState<PersonalRoutine>();
  const [busy, wait] = useState(false);
  const [failed, fail] = useState<string | null>(null);
  const routines = profile.routines ?? [];
  const reminders = profile.reminders ?? [];
  const latest = reminders.find(row => row.ref === editing?.ref);
  async function remove({ ref, revision }: PersonalReminder) {
    if (!act || busy) return;
    wait(true);
    fail(null);
    try {
      await act("remove-reminder", ref, String(revision ?? 1));
    } catch {
      fail(ref);
    } finally {
      wait(false);
    }
  }
  return <div class="flow"><div class="content personal-schedule">
    <h1>{openPage ? <button onClick={() => openPage()}>Schedule <span aria-hidden="true">›</span></button> : "Schedule"}</h1>
    {!openPage && briefings && profile.briefings && <EngineeringBriefing initial={request} consume={consume} control={briefings} settings={profile.briefings} />}
    {!profile.briefings?.schedules.length && !reminders.length && !routines.length && <p>Nothing scheduled</p>}
    {!!routines.length && <h2>Recurring checks</h2>}
    {routines.map(row => <Routine key={row.ref} row={row} edit={() => selectRoutine(row)} timeZone={profile.timeZone} act={act} />)}
    {!!routines.length && !!reminders.length && <h2>Reminders</h2>}
    {reminders.map(row => {
      const scheduled = row.state === "scheduled";
      const status = row.state === "handed-off" && row.late ? "Sent to macOS late" : states[row.state];
      if (openPage) {
        const zone = row.timeZone ?? profile.timeZone;
        return <button key={row.ref} class="agenda-row" onClick={() => openPage(row.ref)}>
          <small><ScheduleTime compact due={row.due} timeZone={zone} profileZone={profile.timeZone} /></small>
          <span>{row.text}</span>{!scheduled && <small>{status}</small>}
        </button>;
      }
      return <article class="reminder-row" key={row.ref} ref={target === row.ref ? selected : null} tabIndex={-1}>
        <div>
          <b>{row.text}</b>
          <small><ScheduleTime due={row.due} timeZone={row.timeZone ?? profile.timeZone} profileZone={profile.timeZone} /></small>
          {!scheduled && <small>{status}</small>}
          {failed === row.ref && <small role="alert">Couldn’t remove this reminder. Try again.</small>}
        </div>
        {act && scheduled ? <ScheduleTools label="reminder" busy={busy} revision={row.revision ?? 1} onOpen={() => edit(row)}>
          <button type="button" disabled={busy} onClick={() => void remove(row)}>Cancel reminder</button>
        </ScheduleTools> : act && <button disabled={busy} onClick={() => void remove(row)}>Remove</button>}
      </article>;
    })}
    {act && routine && <RoutineEditor row={routine} routines={routines} timeZone={profile.timeZone} act={act}
      close={() => selectRoutine(undefined)} />}
    {act && editing && <ReminderEditor row={editing} reminders={reminders} profileZone={profile.timeZone} act={act}
      stale={latest?.state !== "scheduled" || latest.revision !== editing.revision} close={() => edit(undefined)} />}
  </div></div>;
}
