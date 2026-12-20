import type { ViewerItem } from "../../../../assistant/service/protocol.ts";
import type { DecisionRecord } from "../../../../assistant/service/memory/correlations.ts";
import type { CheckControl } from "./session.js";
import { validateView } from "../catalog.js";
import { evidenceGroup } from "../evidence.js";
import { calendarName, EventTime } from "./agenda.js";
import { Choices } from "./checks.js";
import { SourceTime } from "./source-status.js";

type Decision = NonNullable<ViewerItem["decision"]>;

function Evidence({ decision, revision }: { decision: Decision; revision: number }) {
  const { event, mail, commitment } = decision;
  const refs = commitment ? ["r0", "r1", "r2"] : ["r0", "r1"];
  const leaves = validateView({ raw: decision.layout ?? "", scope: { surfaceId: "answer" + revision, refs, revision } });
  function fact(ref: string) {
    if (ref === "r0") return <section key={ref}>
      <h3>Gmail</h3>
      {mail.received && <small>Received <SourceTime value={mail.received} /></small>}
      <p>{mail.excerpt}</p>
    </section>;
    if (ref === "r1") return <section key={ref}>
      <h3>{calendarName(event.resource)}</h3>
      <EventTime event={event} /><p>{event.title}</p>
    </section>;
    const due = commitment?.due;
    return <section key={ref}>
      <h3>Saved commitment</h3>
      {due && <EventTime event={{ allDay: false, start: new Date(due.from).toISOString(), end: new Date(due.until).toISOString() }} />}
      <p>{commitment?.subject}</p>
    </section>;
  }
  return <details class="decision-sources">
    <summary>{commitment ? "View 3 sources" : "View 2 sources"}</summary>
    {evidenceGroup(leaves, refs, fact)}
  </details>;
}

function TimeChange({ decision }: { decision: Decision }) {
  const { event, move } = decision;
  if (!move) return null;
  return <section class="decision-move">
    <h3>{event.title}</h3>
    <p>{calendarName(event.resource)} · Version {event.revision}</p>
    <b>Current</b><EventTime event={event} />
    <b>Proposed</b><EventTime event={{ ...move, allDay: event.allDay }} />
    <small>Preview only. Your calendar stays unchanged.</small>
  </section>;
}

export function DecisionDetail({ item, control, discuss, done }: {
  item: ViewerItem; control: CheckControl | undefined;
  discuss: (() => void) | undefined; done: (action: string) => void;
}) {
  const decision = item.decision!;
  const { draft, account, ref } = decision;
  const common = { title: item.title!, account, target: ref, done, control };
  return <div class="decision">
    <h2 class="summary-label">Sam suggests · {account}</h2>
    <p class="recommend">{item.text}</p>
    <p class="reason">{item.note}</p>
    <Evidence decision={decision} revision={item.revision} />
    <TimeChange decision={decision} />
    {draft && <section class="decision-draft">
      <Choices {...common} label="Edit draft" draft={draft} actions={["edit"]} />
      <small>To {draft.recipient} · Private</small>
      <p class="draft-copy">{draft.body}</p>
    </section>}
    <div class="decision-actions">
      <Choices {...common} label="Review options" actions={["rate", "reject", "defer"]} detail={<>
        {draft && <><small>To {draft.recipient} · Version {item.revision}</small><p class="draft-copy">{draft.body}</p></>}
        <TimeChange decision={decision} />
      </>} />
      {discuss && <button class="check-link" onClick={discuss}>Discuss</button>}
    </div>
  </div>;
}

export function History({ entries }: { entries: DecisionRecord[] | undefined }) {
  if (!entries?.length) return null;
  return <details class="decision-sources activity-log">
    <summary>Recent activity</summary>
    <ol>{entries.map((row, index) => <li key={index}>
      {row.title && <b>{row.title}</b>}
      <p>{row.state === "rated" ? "Would approve · Private rating" : row.state === "rejected" ?
        "Not useful · Private rating" : row.state === "withdrawn" ? row.reason + " · Suggestion withdrawn" : row.reason}</p>
      <small><SourceTime value={new Date(row.at).toISOString()} /></small>
    </li>)}</ol>
  </details>;
}
