import { EditRow } from "../../../shared/components/edit-row.js";
import type { RecordItem, RecordEdit } from "../../../../assistant/service/memory/records.ts";
import type { EditReview } from "../../../../assistant/service/record-controls.ts";
import { calendarName } from "./agenda.js";
import { Affected, ChatLossNotice, count, date, description, Interval, ForgetNotice } from "./memory.js";

const relation = { requires: "Requires", supports: "Supported by", contradicts: "Conflicts with" };

export function RecordDetail({ row, correct, review, inspect }: {
  row: RecordItem; correct: (value: string) => void; review: (edit: RecordEdit) => void; inspect: (target: number) => void;
}) {
  const { assertion, revision: target } = row;
  const conversation = assertion.kind === "quote" || assertion.kind === "tentative";
  const label = conversation ? "Conversation" : row.corrected ? "Corrected" : row.saved ? "Saved" : "Source";
  return <li>
    <small>{label} · {date.format(conversation ? row.from : row.learnedAt)}</small>
    <h3>{row.subject}</h3>
    {assertion.kind === "fact" || assertion.kind === "preference" ?
      <EditRow label={assertion.attribute} hint={assertion.value} hintId={"value-" + target}
        value="Correct" onOpen={() => correct(assertion.value)} /> :
      assertion.kind === "commitment" && assertion.status === "open" ? <small>Open commitment</small> :
        <p>{description(row.subject, assertion)}</p>}
    {row.reason && <p>{row.reason}</p>}
    {row.nextStep && <p>{row.nextStep}</p>}
    <Interval due={row.due} />
    {row.origins.length > 0 && <small>{row.origins.map(name => name === "mailbox" ? "Gmail" : calendarName(name)).join(" · ")}</small>}
    {row.links.map(link => <button key={link.revision} type="button" class="check-link"
      onClick={() => inspect(link.revision)}>{relation[link.kind]} · {link.subject}</button>)}
    {row.linkCount > row.links.length && <small>{count(row.linkCount - row.links.length, "more connection")}</small>}
    <small>{row.expiresAt !== undefined ? "Expires " + date.format(row.expiresAt) :
      row.saved ? "Saved separately from chat history" : "Available while the source is current"}</small>
    <div class="source-actions">
      {assertion.kind === "commitment" && assertion.status === "open" &&
        <button type="button" onClick={() => review({ action: "stop", target })}>Stop tracking</button>}
      <button type="button" class="danger" onClick={() => review({ action: "forget", target })}>Forget</button>
    </div>
  </li>;
}

export const confirmation = {
  clear: "Clear permanently", forget: "Forget permanently", stop: "Confirm stop", correct: "Save correction",
};

export function Consequences({ preview }: { preview: EditReview }) {
  const { target, value, action, impact } = preview;
  const removing = action === "forget" || action === "clear";
  return <>
    {target && <p>{description(target.subject, target.assertion)}</p>}
    {action === "correct" && <p>New value · <strong>{value}</strong></p>}
    {action === "stop" && <p>Sam stops automatic checks and keeps a record that you stopped tracking this commitment.</p>}
    {action === "correct" && <p>This replaces the previous value. Sam stops work that depended on it.</p>}
    {action === "clear" && <p>Remove this account’s conversation history and details that depend on it.</p>}
    {action === "forget" && <p>Remove this item and its dependent copies from Sam.</p>}
    <Affected impact={impact} removing={removing} />
    {removing && (action === "forget" && impact.sources > 0 ? <ForgetNotice /> : <ChatLossNotice />)}
    <small>Only in Sam on this device. Gmail and Calendar stay unchanged.</small>
  </>;
}
