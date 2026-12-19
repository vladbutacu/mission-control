import type { ComponentChildren } from "preact";
import type { DecisionChoice } from "../../../../assistant/service/memory/correlations.ts";
import { EditRow } from "../../../shared/components/edit-row.js";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { EditDialog } from "../../../shared/components/edit-dialog.js";
import { decisionActions, optionsFor, type ReviewChange, type ReviewState } from "../../../../assistant/service/review-options.js";
import type { ViewerItem } from "../../../../assistant/service/protocol.ts";
import type { CheckControl, CheckPreview } from "./session.js";
import { SourceTime } from "./source-status.js";
import { ForgetNotice, Affected } from "./memory.js";

type Action = ReviewChange["action"] | DecisionChoice["action"];
type Pending = CheckPreview & { action: Action };
const options: Record<Action, [string, string, string]> = {
  stopReminder: ["Cancel reminder", "Stop this reminder. Keep the saved commitment and all other checks.", "Cancel reminder"],
  rate: ["Would approve", "Save this rating privately. Nothing will be sent or changed in your calendar.", "Save rating"],
  reject: ["Not useful", "Close this suggestion and record your rating privately.", "Save rating"],
  defer: ["Snooze for an hour", "Show this again in one hour if the evidence is still current.", "Snooze"],
  edit: ["Save this private draft?", "Only Sam’s copy changes. Nothing will be sent.", "Save draft"],
  enable: ["Enable checks", "Check confirmed commitments every 24 hours and at agreed times for up to 30 days.", "Enable"],
  daily: ["Every 24 hours", "Check once a day and at agreed times for up to 30 days.", "Save cadence"],
  twice: ["Every 12 hours", "Check twice a day and at agreed times for up to 30 days.", "Save cadence"],
  pause: ["Pause checks", "Hide these follow-ups until you resume. Saved commitments stay in memory.", "Pause"],
  resume: ["Resume checks", "Recheck the evidence and resume this cadence for up to 30 days.", "Resume"],
  remove: ["Remove schedule", "Stop checking this account. Saved commitments stay in memory.", "Remove"],
  handled: ["Already handled", "Mark this commitment complete and stop its follow-ups.", "Mark complete"],
  snooze: ["Snooze for an hour", "Reconsider in one hour if this is still useful.", "Snooze"],
  dismiss: ["Dismiss suggestion", "Hide this suggestion. The commitment stays open.", "Dismiss"],
  abandon: ["Stop tracking", "Close this commitment and stop checks that depend on it.", "Stop tracking"],
  forget: ["Forget commitment", "Remove this commitment and dependent details from Sam.", "Forget"],
};

type Controls = { control: CheckControl | undefined };
type Menu = Controls & {
  target: string; account: string; title: string; label: string; actions: Action[];
  done?: (action: Action) => void;
  draft?: { body: string; recipient: string };
  detail?: ComponentChildren;
};

export function Choices({ target, title, label, account, actions, control, done, draft, detail }: Menu) {
  const [open, show] = useState(false);
  const [body, update] = useState(draft?.body ?? "");
  const [busy, wait] = useState(false);
  const [pending, review] = useState<Pending | null>(null);
  const [error, fail] = useState("");
  const first = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const previous = useRef(target);
  const serial = useRef(0);

  function close() {
    serial.current++;
    if (pending && !busy) void control?.({ op: "cancel", review: pending.review }).catch(() => {});
    show(false);
    review(null);
    wait(false);
    fail("");
    update(draft?.body ?? "");
  }

  useLayoutEffect(() => () => { serial.current++; }, []);
  useLayoutEffect(() => {
    if (previous.current === target) return;
    previous.current = target;
    if (!open || (!pending && !busy)) return;
    serial.current++;
    wait(false);
    review(null);
    fail("Sources refreshed. Review this again.");
  }, [target, open, pending, busy]);
  useLayoutEffect(() => {
    if (!open) return;
    if (!control) { close(); return; }
    (editor.current ?? first.current)?.focus();
    if (!pending) return;
    const timer = setTimeout(() => {
      serial.current++;
      wait(false);
      review(null);
      fail("Review expired. Choose again.");
    }, Math.max(0, pending.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [open, pending, !!control]);

  async function submit(action: Action) {
    if (!control || busy) return;
    const turn = ++serial.current;
    wait(true);
    fail("");
    try {
      if (!pending) {
        const result = await control({ op: "preview", ref: target, action, ...(draft && { body }) });
        if (!result || result.expiresAt <= Date.now() || (draft && result.body !== body)) throw Error();
        if (turn === serial.current) review({ action, ...result });
        else void control({ op: "cancel", review: result.review }).catch(() => {});
        return;
      }
      if (pending.action !== action || Date.now() >= pending.expiresAt ||
          await control({ op: "confirm", review: pending.review }) !== null) throw Error();
      if (turn === serial.current) { show(false); review(null); }
      done?.(action);
    } catch {
      if (turn === serial.current) {
        review(null);
        fail("Couldn’t verify this change. Check the latest details.");
      }
    } finally { if (turn === serial.current) wait(false); }
  }
  if (!control) return null;
  const danger = pending && ["remove", "abandon", "forget"].includes(pending.action);
  return <div class={draft ? "source-manager draft-edit" : "source-manager check-actions"}>
    {draft ? <EditRow label="Draft" value="Edit" onOpen={() => show(true)} /> :
      <button onClick={() => show(true)}>{label}</button>}
    <EditDialog open={open} title={pending ? options[pending.action][0] : label} busy={busy && !!pending} readOnly onClose={close}>
      {open && <>
        <small>{account} · This device only</small>
        <h3>{title}</h3>
        {error && <p role="alert">{error}</p>}
        {draft && <small>To {draft.recipient}</small>}
        {pending ? <>
          {pending.body ? <p class="draft-copy">{pending.body}</p> : detail}
          <p>{options[pending.action][1]}</p>
          {pending.impact && <Affected impact={pending.impact} removing={pending.action === "forget"} />}
          {pending.action === "forget" && <ForgetNotice />}
          <div class="source-actions">
            <button type="button" ref={first} data-autofocus disabled={busy} onClick={close}>
              {pending.action === "stopReminder" ? "Keep reminder" : "Cancel"}
            </button>
            <button type="button" class={danger ? "apply danger" : "apply"} disabled={busy}
              onClick={() => void submit(pending.action)}>{busy ? "Saving…" : options[pending.action][2]}</button>
          </div>
        </> : draft ? <>
          <textarea ref={editor} aria-label="Draft reply" autoComplete="off" spellcheck={false} readOnly={busy}
            rows={5} value={body} maxLength={4096} onInput={event => update(event.currentTarget.value)} />
          <div class="source-actions">
            <button type="button" onClick={close}>Cancel</button>
            <button type="button" class="apply" disabled={busy || !body.trim() || body === draft.body}
              onClick={() => void submit("edit")}>Review draft</button>
          </div>
        </> : <div class="source-choices">{actions.map((action, index) =>
          <button type="button" key={action} {...(!index && { "data-autofocus": true, ref: first })}
            disabled={busy} onClick={() => void submit(action)}>{options[action][0]}</button>)}</div>}
        {busy && !pending && <small role="status">Checking…</small>}
      </>}
    </EditDialog>
  </div>;
}

export function Stamp({ at }: { at: number }) {
  return <SourceTime value={new Date(at).toISOString()} />;
}

export function CheckStatus({ row }: { row: ReviewState }) {
  return <small class="check-status">{row.account} · {row.state === "active" ? "Every " + row.minutes / 60 + " hours" :
    row.state === "off" ? "Checks off" : "Checks paused"}
    {row.waiting && <strong role="status">Waiting for Gmail to catch up</strong>}</small>;
}

export function ScheduleChecks({ row, control }: Controls & { row: ReviewState }) {
  return <section class="review-plan">
    <h3>Commitment checks</h3>
    <CheckStatus row={row} />
    {row.nextAt !== null && <p>Next · <Stamp at={row.nextAt} /></p>}
    {row.lastAt !== null && <small>Last checked · <Stamp at={row.lastAt} /></small>}
    {row.expiresAt !== null && <small>Permission expires · <Stamp at={row.expiresAt} /></small>}
    <Choices key={row.ref} target={row.ref} account={row.account} title="Commitment checks"
      label={row.state === "off" ? "Set up checks" : "Manage checks"} actions={optionsFor(row)} control={control} />
  </section>;
}

export function FollowDetail({ item, original, done, control }: Controls & {
  item: ViewerItem; original: ViewerItem | undefined; done: (action: Action) => void;
}) {
  const row = item.followUp!;
  const [expanded, show] = useState(false);
  const same = row.through && Date.parse(row.through) === row.dueAt;
  return <>
    <h2 class="summary-label">{row.kind === "reminder" ? "Reminder" : "Follow-up"} · {row.account}</h2>
    <p class="recommend">{item.note}</p>
    {row.through ? <p class="effect">No later message in this Gmail thread {same ? "at the agreed check on" : "through"} <SourceTime value={row.through} />.
      You may have heard back elsewhere.</p> : row.target !== undefined ? <p class="effect">{row.prerequisite} is still open.
      Allow {row.leadMinutes} minutes before <Stamp at={row.target} />.</p> : <p class="effect">{item.text}</p>}
    {!same && <p class="check-due">{row.target !== undefined ? "Latest start" :
      "Agreed check"} · <Stamp at={row.dueAt} /></p>}
    {original && <button class="check-link" aria-expanded={expanded} onClick={() => show(!expanded)}>
      {expanded ? "Hide original message" : "View original message"}
    </button>}
    {original && expanded && <section class="check-original">
      <h3>{original.title || "Original message"}</h3>
      {original.provenance?.received && <small>Received <SourceTime value={original.provenance.received} /></small>}
      <p class="source">{original.text || "No excerpt available."}</p>
    </section>}
    <Choices key={row.ref} target={row.ref} account={row.account} title={item.title!}
      actions={decisionActions} label="Review options" done={done} control={control} />
  </>;
}
