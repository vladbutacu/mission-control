import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { EditRow } from "@ui/shared/components/edit-row.js";
import type { LifecycleInput, RuleOperation } from "../../../shared/assistant-lifecycle.ts";
import { messageLimit, type Lifecycle } from "./lifecycle.js";

const actions = { pause: "Pause", resume: "Resume", retire: "Retire", restore: "Restore", undo: "Undo", recover: "Retry" };
const states = { active: "Active", paused: "Paused", retired: "Retired", attention: "Needs attention", revoked: "Revoked" };

function instant(at: number | null, timeZone: string) {
  return at === null ? "No next run" : new Intl.DateTimeFormat("en-GB", {
    timeZone, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit"
  }).format(at);
}

function TimeEdit({ model, start }: { model: Lifecycle; start: () => void }) {
  const [open, show] = useState(false);
  const [message, type] = useState("");
  const item = model.item;
  if (!item) return null;
  return <>
    <EditRow label="time" disabled={model.pending} onOpen={() => show(true)} />
    <EditDialog open={open} title="Change reminder time" primaryLabel="Preview change"
      description={item.title + " · " + item.trigger.zone} onClose={() => show(false)}
      onSubmit={() => {
        if (!message.trim()) return;
        start();
        show(false);
        void model.ask(message.trim(), item).then(ok => { if (ok) type(""); });
      }}>
      <EditField label="When should it run?" htmlFor="reminderTime">
        <input id="reminderTime" required maxLength={messageLimit} placeholder="Only next time at 10:30"
          value={message} onInput={event => type(event.currentTarget.value)} />
      </EditField>
    </EditDialog>
  </>;
}

export function Activity({ model, discuss, visible = true }: {
  model: Lifecycle; discuss?: () => void; visible?: boolean;
}) {
  const { item, reply, failed, pending, question } = model;
  const region = useRef<HTMLElement>(null);
  function send(input: LifecycleInput) {
    region.current?.focus({ preventScroll: true });
    void model.send(input);
  }
  const editing = useRef(false);
  useLayoutEffect(() => {
    if (!editing.current || pending) return;
    editing.current = false;
    if (document.activeElement === document.body || document.activeElement?.closest("dialog")) {
      region.current?.focus({ preventScroll: true });
    }
  }, [reply, pending, failed]);
  if (!model.enabled || (!item && !reply && !failed && !pending)) return null;
  const proposal = reply?.kind === "proposal" ? reply : null;
  if (!visible && !pending && !reply && !failed) return null;
  const blocked = item?.state === "attention" && !item.allowed.includes("recover");
  const zone = item?.trigger.zone ?? "Europe/Amsterdam";
  function action(operation: RuleOperation, secondary: boolean) {
    if (operation === "next" || operation === "reschedule") return null;
    if (secondary !== (operation === "undo" || operation === "retire")) return null;
    return <button key={operation} disabled={pending} onClick={() => preview(operation)}>{actions[operation]}</button>;
  }
  function preview(operation: Exclude<RuleOperation, "next" | "reschedule">) {
    if (!item) return;
    const { id, revision, snapshot } = item;
    send({ operation: "preview", reference: { id, revision, snapshot }, change: { operation } });
  }
  const localTime = item?.nextRun == null ? null : new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, hour: "2-digit", minute: "2-digit"
  }).format(item.nextRun);
  return <section ref={region} tabIndex={-1} class="activity" aria-label="Review reminder">
    {discuss && question && <div class="question">{question}</div>}
    {item && (visible || proposal) && <div class="between">
      <b>{item.title}</b><strong>{states[item.state]}</strong>
    </div>}
    <div role="status">
      {blocked && visible && !pending && !proposal && item.reason}
      {pending && "Checking reminder…"}
      {reply?.kind === "clarify" && reply.question}
      {reply?.kind === "changed" && "Reminder updated."}
      {reply?.kind === "cancelled" && "Change cancelled."}
      {reply && "item" in reply && !item && "No review reminder."}
    </div>
    {failed && <p role="alert">Couldn’t verify this change. Check the schedule and try again.</p>}
    {item && (visible || proposal) && <>
      <p>{item.nextRun !== null && "Next · "}{instant(item.nextRun, zone)} · {item.trigger.days === "daily" ? "Daily" : "Weekdays"}
        {localTime !== item.trigger.time && " at " + item.trigger.time}</p>
      <small>You · Mission Control · {zone}</small>
      {!blocked && reply?.kind === "explain" && <p>{item.reason}</p>}
      {proposal ? <div class="rule-preview">
        <p>{proposal.quote.summary}</p>
        <small>{instant(proposal.quote.nextRun, zone)} · {zone}</small>
        <div class="buttons">{(["confirm", "cancel"] as const).map(operation =>
          <button key={operation} class={operation === "confirm" ? "primary" : ""}
            onClick={() => send({ operation, quote: proposal.quote, confirmationId: proposal.confirmationId })}>
            {operation === "confirm" ? "Confirm change" : "Cancel"}
          </button>)}</div>
      </div> : <>
        <div class="buttons">
          {item.allowed.map(operation => action(operation, false))}
          {discuss && <button class="discuss" onClick={discuss}>Discuss reminder</button>}
          {!discuss && item.allowed.some(op => op === "next" || op === "reschedule") &&
            <TimeEdit key={item.snapshot} model={model} start={() => { editing.current = true; }} />}
        </div>
      </>}
      <details>
        <summary>Why it ran · Details</summary>
        {!blocked && reply?.kind !== "explain" && <p>{item.reason}</p>}
        <small>{item.permissions}</small>
        {!proposal && <div class="buttons">{item.allowed.map(operation => action(operation, true))}</div>}
        <small>Last change · {item.lastChange}</small>
        <small>Permission expires · {instant(item.expiresAt, zone)}</small>
        <ol>{item.history.map(row => <li key={row.revision + ":" + row.at + ":" + row.label}>{row.label} · {instant(row.at, zone)}</li>)}</ol>
      </details>
    </>}
  </section>;
}
