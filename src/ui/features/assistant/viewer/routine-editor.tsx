import { useRef, useState } from "preact/hooks";
import type { PersonalAction, PersonalRoutine } from "../../../../assistant/personal/contract.ts";
import { checkPurpose, validCheckTitle, nextCheckAfterEdit, validCheckMinutes, wouldRequireRenewal } from "../../../../assistant/personal/routine-time.ts";
import { EditDialog, EditField } from "../../../shared/components/edit-dialog.js";
import { ScheduleTime } from "./schedule-time.js";

type Props = {
  row: PersonalRoutine; routines: PersonalRoutine[]; timeZone: string; act: PersonalAction; close: () => void;
};

export function RoutineEditor({ row, routines, timeZone, act, close }: Props) {
  const [title, rename] = useState(row.text);
  const titleField = useRef<HTMLInputElement>(null);
  const titleError = validCheckTitle(title) ? "" : "Enter a title up to 1,024 characters.";
  const text = title.trim();
  const [value, type] = useState(String(row.minutes));
  const [error, report] = useState("");
  const [busy, wait] = useState(false);
  const pending = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const latest = routines.find(item => item.ref === row.ref);
  const stale = !latest || latest.text !== row.text || latest.next !== row.next || latest.minutes !== row.minutes ||
    latest.state !== row.state || latest.renewal !== row.renewal || latest.expires !== row.expires;
  const minutes = Number(value);
  const now = Date.now();
  const next = nextCheckAfterEdit(row, minutes, now);
  const paused = row.state === "paused";

  function validate() {
    if (!/^\d+$/.test(value) || !validCheckMinutes(minutes)) return "Enter 5 to 1,440 whole minutes.";
    if (routines.some(item => item.ref !== row.ref && item.minutes === minutes)) return "Another check already uses this interval.";
    if ((!paused && next === null) || wouldRequireRenewal(row, minutes, now)) {
      return "Choose a shorter interval within the current approval.";
    }
    return "";
  }
  const invalid = validate();
  const problem = invalid || error;
  async function save() {
    if (pending.current || stale) return;
    if (titleError) {
      titleField.current?.focus();
      return;
    }
    if (invalid || (minutes === row.minutes && text === row.text)) {
      if (!invalid) report("Change the title or interval.");
      field.current?.focus();
      return;
    }
    const at = Date.now();
    if (wouldRequireRenewal(row, minutes, at) || (!paused && row.next !== null && row.next <= at) ||
        nextCheckAfterEdit(row, minutes, at) !== next) {
      report("The run time changed. Review the next run before saving.");
      return;
    }
    pending.current = true;
    wait(true);
    report("");
    try {
      await act("edit-routine", row.ref, { minutes, previousNext: row.next, next, ...(text !== row.text && { text }) });
      close();
    } catch {
      report("Couldn’t update the check. Review the schedule and try again.");
    } finally {
      pending.current = false;
      wait(false);
    }
  }

  return <div class="source-manager schedule-editor">
    <EditDialog open title="Edit recurring check" onClose={close} onSubmit={save} busy={busy} readOnly={stale && !busy}
      error={stale && !busy ? "This check changed. Reopen it to see the latest schedule." : null}>
      <fieldset disabled={busy || stale}>
        <b>{checkPurpose}</b>
        <EditField label="Title" htmlFor="routine-title"
          hint={titleError && <span id="routine-title-error" role="alert">{titleError}</span>}>
          <input ref={titleField} id="routine-title" value={title} maxLength={1024} autoComplete="off"
            aria-invalid={!!titleError} aria-describedby={titleError ? "routine-title-error" : undefined}
            onInput={event => { rename(event.currentTarget.value); report(""); }} />
        </EditField>
        <EditField label="Interval (minutes)" htmlFor="routine-minutes"
          hint={problem && <span id="routine-error" role="alert">{problem}</span>}>
          <input ref={field} id="routine-minutes" inputMode="numeric" autoComplete="off" value={value}
            aria-invalid={!!problem} aria-describedby={problem ? "routine-error" : undefined}
            onInput={event => { type(event.currentTarget.value); report(""); }} />
        </EditField>
        <small role="status">{paused ? row.renewal ? "Paused · Renewal required" : "Stays paused" :
          !invalid && next !== null && <>Next run · <ScheduleTime due={next} timeZone={timeZone} profileZone={timeZone} /></>}</small>
        <small>Approval expires · <ScheduleTime due={row.expires} timeZone={timeZone} profileZone={timeZone} /></small>
      </fieldset>
    </EditDialog>
  </div>;
}
