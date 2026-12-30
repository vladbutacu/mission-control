import { useRef, useState } from "preact/hooks";
import type { PersonalAction, PersonalProfile, PersonalProposal } from "../../../../assistant/personal/contract.ts";
import { EditDialog, EditField } from "../../../shared/components/edit-dialog.js";
import { ReminderTime } from "./personal-routines.js";

type Preview = Extract<PersonalProposal, { kind: "google" }>;
type Receipt = NonNullable<PersonalProfile["receipt"]>;

function outcome(kind: Receipt["kind"]) {
  return kind === "mail" ? "Sam couldn’t verify whether the email was sent. Check Sent mail before sending again."
    : "Sam couldn’t verify whether the event moved. Check your calendar before making another change.";
}

export function GoogleReceipt({ receipt, timeZone, act }: { receipt: Receipt; timeZone: string; act?: PersonalAction }) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const verified = receipt.kind === "mail" ? "Gmail accepted the reply." : "Event moved.";
  const stale = receipt.kind === "mail" ? "Email preview expired." : "Event preview expired.";
  return <p role="status">
    {receipt.state === "verified" ? verified : receipt.state === "stale" ? stale :
      receipt.state === "rejected" ? "Gmail rejected the reply." : outcome(receipt.kind)}
    {receipt.reply && <a target="_blank" rel="noopener noreferrer"
      href={"https://mail.google.com/mail/?authuser=" + encodeURIComponent(receipt.reply.account) + "#all/" + encodeURIComponent(receipt.reply.target.thread)}>Open Gmail thread</a>}
    {(receipt.reply || receipt.move) && receipt.state === "unverified" && act && <button disabled={busy} onClick={() => {
      setBusy(true); fail("");
      const intent = receipt.reply?.intent ?? receipt.move!.intent;
      void act("reconcile", intent).catch(() => fail(receipt.reply
        ? "Could not verify the reply. Check Gmail before sending again."
        : "Could not verify the move. Check Calendar before making another change."))
        .finally(() => setBusy(false));
    }}>{receipt.reply ? "Check Gmail result" : "Check Calendar result"}</button>}
    {error && <small role="alert">{error}</small>}
    <small><ReminderTime due={receipt.at} timeZone={timeZone} /></small>
  </p>;
}

function Details({ change, timeZone }: { change: Preview["change"]; timeZone: string }) {
  if (change.kind === "mail") return <>
    <small>From · <bdi>{change.account}</bdi></small>
    <small>To · <bdi>{change.to}</bdi></small>
    {change.reply && <>
      <small>Original From · <bdi>{change.reply.from}</bdi></small>
      {change.reply.replyTo && <small>Reply-To · <bdi>{change.reply.replyTo}</bdi></small>}
      <small>Thread · {change.reply.thread}</small>
    </>}
    <p><bdi><b>{change.subject}</b></bdi></p>
    <p dir="auto">{change.body}</p>
  </>;
  const date = new Intl.DateTimeFormat(undefined, {
    timeZone, year: "numeric", month: "short", day: "numeric", hour: "numeric",
    minute: "2-digit", second: "2-digit", timeZoneName: "longOffset",
  });
  const instant = (iso: string) => <time dateTime={iso}>{date.format(Date.parse(iso))}</time>;
  return <>
    <b>{change.title}</b>
    <small>{change.account} · {change.calendar} · {timeZone}</small>
    <small>Event ID · {change.event}</small>
    <p>Current · {instant(change.from)} to {instant(change.until)}</p>
    <p>Proposed · {instant(change.start)} to {instant(change.end)}</p>
    <small>Start time zone · {change.startTimeZone}</small>
    <small>End time zone · {change.endTimeZone}</small>
    <small>Participants · {change.attendees.length ? change.attendees.join(", ") : "None"}</small>
    <small>Notifications · {change.notification === "all" ? "Google will notify all participants" : "No participant notifications"}</small>
    <small>Conflicts · {change.conflicts.length ? change.conflicts.map(row => `${row.title} (${row.from} to ${row.until})`).join("; ") : "None found"}</small>
  </>;
}

type Props = { proposal: Preview; act: PersonalAction; timeZone: string };

export function GoogleReview({ proposal, act, timeZone }: Props) {
  const { change } = proposal;
  const [editing, edit] = useState(false);
  const [dirty, mark] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const locked = useRef(false);
  const fields = useRef<HTMLDivElement>(null);
  const mail = change.kind === "mail";
  async function submit(action: "confirm" | "cancel" | "revise") {
    if (locked.current || (action === "confirm" && !proposal.allowed)) return;
    locked.current = true;
    wait(true);
    fail("");
    try {
      if (action === "revise") {
        const values = Array.from(fields.current!.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea"),
          field => [field.name, field.value] as const);
        await act(action, proposal.ref, JSON.stringify(Object.fromEntries(values)));
      } else {
        await act(action, proposal.ref);
      }
      edit(false);
    } catch {
      if (action === "confirm") {
        fail(outcome(change.kind));
      } else {
        fail("Couldn’t update the preview.");
        locked.current = false;
        wait(false);
      }
    }
  }
  return <section class="proposal-review google-review" aria-label={mail ? "Review email" : "Review event"}>
    <Details change={change} timeZone={timeZone} />
    {!proposal.allowed && <small>{mail && change.reply
      ? "To send replies, verify this mailbox in Settings → Connectors → Gmail → Access. Then request a new preview."
      : "Read-only · Google write access is off."}</small>}
    <div class="buttons">
      {proposal.allowed && <button disabled={busy} onClick={() => void submit("confirm")}>
        {mail ? "Send email" : "Move event"}
      </button>}
      <button disabled={busy} aria-haspopup="dialog" onClick={() => { fail(""); edit(true); }}>Edit</button>
      <button disabled={busy} onClick={() => void submit("cancel")}>Cancel</button>
    </div>
    {!editing && error && <small role="alert">{error}</small>}
    {editing && <div class="source-manager google-editor">
      <EditDialog open title={mail ? "Edit email" : "Edit event times"} busy={busy} dirty={dirty} error={error}
        onClose={() => { edit(false); mark(false); fail(""); }} primaryLabel="Update preview" onSubmit={() => submit("revise")}>
        <div ref={fields} onInput={() => mark(true)}>
          {mail ? <>
            <EditField label="To" htmlFor="draft-to">
              <input id="draft-to" name="to" required readOnly={!!change.reply} defaultValue={change.to} />
            </EditField>
            <EditField label="Subject" htmlFor="draft-subject">
              <input id="draft-subject" name="subject" readOnly={!!change.reply} defaultValue={change.subject} />
            </EditField>
            <EditField label="Body" htmlFor="draft-body">
              <textarea rows={7} id="draft-body" name="body" defaultValue={change.body} />
            </EditField>
          </> : <>
            <EditField label="Start (ISO 8601 with offset)" htmlFor="draft-start">
              <input id="draft-start" name="start" required defaultValue={change.start} />
            </EditField>
            <EditField label="End (ISO 8601 with offset)" htmlFor="draft-end">
              <input id="draft-end" name="end" required defaultValue={change.end} />
            </EditField>
          </>}
        </div>
      </EditDialog>
    </div>}
  </section>;
}
