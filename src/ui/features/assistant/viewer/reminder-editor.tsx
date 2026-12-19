import { useMemo, useRef, useState } from "preact/hooks";
import type { PersonalAction, PersonalReminder, ReminderEdit } from "../../../../assistant/personal/contract.ts";
import { namedZone, quietHours } from "../../../../assistant/personal/reminder-time.ts";
import { localInstant } from "../../../../core/time/local-instant.ts";
import { localTimeOptions } from "../../../../core/time/recurrence.ts";
import { EditDialog, EditField } from "../../../shared/components/edit-dialog.js";
import { wallClock } from "./schedule-time.js";

type Clock = ReturnType<typeof wallClock>;
type Field = "title" | "date" | "time" | "zone" | "occurrence";

type Validation = Partial<Record<Field, string>> & { due?: number; choices?: number[] };

function resolve(clock: Clock, initial: Clock, original: number, selected: number | undefined): Validation {
  const { date, time, timeZone } = clock;
  if (!date) return { date: "Enter a date." };
  if (!time) return { time: "Enter a time." };
  if (!namedZone(timeZone)) return { zone: "Enter a time zone name, such as Europe/Paris." };
  try {
    const choices = localTimeOptions(date, time, timeZone);
    if (!choices.length) return { time: "This local time doesn’t exist. Choose another time." };
    const unchanged = initial.date === date && initial.time === time && initial.timeZone === timeZone;
    const originalMinute = Math.floor(original / 60000) * 60000;
    if (choices.length === 1) return { due: unchanged ? original : choices[0]! };
    if (unchanged && (selected === undefined || selected === originalMinute)) return { choices, due: original };
    if (selected !== undefined && choices.includes(selected)) return { choices, due: selected };
    return { choices, occurrence: "This time occurs twice. Choose one." };
  } catch {
    return { zone: "Enter a valid time zone, such as Europe/Paris." };
  }
}

type Props = {
  row: PersonalReminder; reminders: PersonalReminder[]; stale: boolean;
  profileZone: string; act: PersonalAction; close: () => void;
};

export function ReminderEditor({ row, reminders, stale, profileZone, act, close }: Props) {
  const initial = useMemo(() => wallClock(row.due, row.timeZone ?? profileZone), [row, profileZone]);
  const [clock, update] = useState(initial);
  const [text, type] = useState(row.text);
  const [selected, select] = useState<number>();
  const [busy, wait] = useState(false);
  const [failure, report] = useState("");
  const pending = useRef(false);
  const result = useMemo(() => resolve(clock, initial, row.due, selected), [clock, initial, row.due, selected]);
  const { due, choices } = result;
  const fields = useRef<HTMLFieldSetElement>(null);

  function change(patch: Partial<Clock>) {
    report("");
    select(undefined);
    update({ ...clock, ...patch });
  }
  function errors(): Partial<Record<Field, string>> {
    if (!text.trim() || /\p{Cc}/u.test(text) || text.trim().length > 1024) return { title: "Enter a title up to 1,024 characters." };
    if (due !== undefined && due <= Date.now()) return { date: "Choose a future date and time." };
    if (reminders.some(item => item.ref !== row.ref && item.due === due && item.text === text.trim())) {
      return { title: "A reminder with this title is already scheduled for that time." };
    }
    const { due: _due, choices: _choices, ...invalid } = result;
    return invalid;
  }
  const invalid = errors();
  function field(name: Field) {
    return {
      id: "reminder-" + name,
      "aria-invalid": !!invalid[name],
      "aria-describedby": invalid[name] ? "error-" + name : undefined,
    };
  }
  function hint(name: Field) {
    return invalid[name] && <span id={"error-" + name} role="alert">{invalid[name]}</span>;
  }
  async function save() {
    if (pending.current || stale) return;
    const problem = Object.keys(errors())[0];
    if (problem || due === undefined) {
      fields.current?.querySelector<HTMLElement>("#reminder-" + problem)?.focus();
      if (due !== undefined && due <= Date.now()) report("Choose a future date and time.");
      return;
    }
    const edit: ReminderEdit = { revision: row.revision ?? 1, text: text.trim(), ...clock, due };
    pending.current = true;
    wait(true);
    report("");
    try {
      await act("edit-reminder", row.ref, edit);
      close();
    } catch {
      report("Couldn’t save this reminder. Check the latest schedule and try again.");
    } finally {
      pending.current = false;
      wait(false);
    }
  }

  return <div class="source-manager schedule-editor">
    <EditDialog open title="Edit reminder" onClose={close} onSubmit={save} busy={busy} readOnly={stale && !busy}
      error={stale && !busy ? "This reminder is no longer current. Reopen Schedule to check it." : failure}>
      <fieldset ref={fields} disabled={busy || stale}>
        <EditField label="Title" htmlFor="reminder-title" hint={hint("title")}>
          <input {...field("title")} value={text} maxLength={1024} autoComplete="off"
            onInput={e => { report(""); type(e.currentTarget.value); }} />
        </EditField>
        <EditField label="Date" htmlFor="reminder-date" hint={hint("date")}>
          <input {...field("date")} type="date" value={clock.date} onInput={e => change({ date: e.currentTarget.value })} />
        </EditField>
        <EditField label="Time" htmlFor="reminder-time" hint={hint("time")}>
          <input {...field("time")} type="time" value={clock.time} onInput={e => change({ time: e.currentTarget.value })} />
        </EditField>
        <EditField label="Time zone" htmlFor="reminder-zone" hint={hint("zone")}>
          <input {...field("zone")} value={clock.timeZone} autoComplete="off" spellcheck={false}
            onInput={e => change({ timeZone: e.currentTarget.value })} />
        </EditField>
        {choices && <EditField label="Clock occurrence" htmlFor="reminder-occurrence" hint={hint("occurrence")}>
          <select {...field("occurrence")} value={due === undefined ? "" : String(Math.floor(due / 60000) * 60000)} onChange={e => {
            report("");
            select(e.currentTarget.value ? Number(e.currentTarget.value) : undefined);
          }}>
            <option value="">Choose an occurrence</option>
            {choices.map((at, index) => <option value={String(at)}>
              {index === 0 ? "First" : "Second"} · UTC{localInstant(new Date(at).toISOString(), clock.timeZone).slice(23).replace("Z", "+00:00")}
            </option>)}
          </select>
        </EditField>}
        {due !== undefined && due > Date.now() && quietHours(due, profileZone) &&
          <small role="status">During quiet hours in {profileZone} (22:00 to 08:00). No alert will appear.</small>}
      </fieldset>
    </EditDialog>
  </div>;
}
