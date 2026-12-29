import { useEffect, useState } from "preact/hooks";
import type { BriefingControl, BriefingPreview, BriefingSchedule, BriefingSettings } from "../../../../shared/assistant-briefing.ts";
import { ReminderTime } from "./personal-routines.js";

type Props = { initial?: string | undefined; consume?: (() => void) | undefined; control: BriefingControl; settings: BriefingSettings };

export function EngineeringBriefing({ settings, control, initial, consume }: Props) {
  const [current, update] = useState(settings);
  useEffect(() => update(settings), [settings]);
  const [edit, select] = useState<BriefingSchedule | "new">();
  const [projects, choose] = useState<string[]>([]);
  const [request, describe] = useState("");
  useEffect(() => {
    if (initial) { select("new"); describe(initial); consume?.(); }
  }, [initial]);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [preview, review] = useState<BriefingPreview>();
  const [sample, show] = useState("");
  function reset() { review(undefined); show(""); fail(""); }
  function open(row?: BriefingSchedule) {
    reset();
    describe(row?.request ?? "");
    choose(row?.projects ?? []);
    select(row ?? "new");
  }
  async function submit(input: Parameters<BriefingControl>[0]) {
    if (busy) return;
    wait(true);
    fail("");
    try {
      const result = await control(input);
      if (result?.settings) {
        update(result.settings);
        reset();
        select(undefined);
      } else if (result?.clarify) fail(result.clarify);
      else if (result?.preview) review(result.preview);
      else if (result?.sample) show(result.sample);
      else throw Error();
    } catch {
      reset();
      fail("Couldn’t verify this briefing. Reopen Schedule and check access.");
    } finally { wait(false); }
  }
  return <section>
    <h2>Engineering briefings</h2>
    {!edit && current.schedules.map(row => <article key={row.id} class="reminder-row">
      <div>
        <b>{row.request}</b>
        <small>{row.paused ? "Paused" : row.next ? <ReminderTime due={row.next} timeZone={row.zone} /> : "Expired"}</small>
        <details><summary>Run history</summary>
          {row.history.map(run => <p key={run.at}><ReminderTime due={run.at} timeZone={row.zone} />
            {run.failed ? " · Failed · " : " · "}{run.summary}</p>)}
          {!row.history.length && <small>No runs yet</small>}
        </details>
        <button disabled={busy} onClick={() => open(row)}>Edit</button>
        <button disabled={busy} onClick={() => void submit({ action: row.paused ? "resume" : "pause",
          id: row.id, revision: row.revision })}>{row.paused ? "Resume" : "Pause"}</button>
        <button disabled={busy} onClick={() => void submit({ action: "remove", id: row.id, revision: row.revision })}>Remove</button>
      </div>
    </article>)}
    {edit ? <fieldset disabled={busy}>
      <legend>Blocked tickets and pending reviews</legend>
      <label>Describe your weekday schedule
        <textarea value={request} maxLength={500} placeholder="Every weekday at 9am" onInput={e => {
          describe(e.currentTarget.value); reset();
        }} />
      </label>
      {current.projects.map(p => <label key={p.id}><input type="checkbox" checked={projects.includes(p.id)}
        onChange={e => { choose(e.currentTarget.checked ? [...projects, p.id] : projects.filter(id => id !== p.id)); reset(); }} />
        {p.name}</label>)}
      {!current.projects.length && <small>Grant project status access first.</small>}
      {preview ? <div>
        <p>Read status only · {preview.projects.join(", ")}</p>
        <p>{preview.model} · {preview.destination} · Up to {preview.limit} tickets</p>
        <b>Next runs · {preview.zone}</b>
        {preview.next.map(due => <p key={due}><ReminderTime due={due} timeZone={preview.zone} /></p>)}
        {edit !== "new" && edit.paused && <p>Stays paused until you resume.</p>}
        <p>Expires <ReminderTime due={preview.expires} timeZone={preview.zone} /></p>
        <p>After sleep, only the latest missed run is checked. Unchanged days stay silent.</p>
        <button onClick={() => void submit({ action: "sample", ref: preview.ref })}>Run once</button>
        {sample && <p role="status">{sample}</p>}
        <button onClick={() => void submit({ action: "confirm", ref: preview.ref })}>
          {edit === "new" ? "Enable schedule" : "Save changes"}</button>
      </div> : <button disabled={!projects.length || !request.trim()} onClick={() => void submit({
        action: "preview", request, projects, ...(edit === "new" ? {} : { replace: { id: edit.id, revision: edit.revision } })
      })}>Preview schedule</button>}
      <button onClick={() => { reset(); select(undefined); }}>Cancel</button>
    </fieldset> : <button disabled={busy} onClick={() => open()}>New briefing</button>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
