import type { RecordImpact } from "../../../../assistant/service/memory/records.ts";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { EditDialog } from "../../../shared/components/edit-dialog.js";
import type { MemoryAssertion } from "../../../../assistant/memory-revisions.ts";
import type { Advisory, Citation } from "../../../../assistant/service/memory/advisory.ts";
import type { Located, MemoryPreview, MemoryReceipt } from "../../../../assistant/service/memory-controls.ts";
import type { SourceRow } from "../../../../assistant/service/source-controls.ts";
import type { ViewerItem } from "../../../../assistant/service/protocol.ts";
import type { MemoryControl } from "./session.js";

type Proposal = NonNullable<Advisory["proposal"]>;
export type InboxRow = ViewerItem & { memory?: Advisory };
export const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", timeZone: "Europe/Amsterdam", timeZoneName: "short" });

export function description(subject: string, assertion: MemoryAssertion) {
  switch (assertion.kind) {
    case "fact":
    case "preference": return subject + " · " + assertion.attribute + " · " + assertion.value;
    case "commitment": return subject + (assertion.status === "open" ? "" :
      assertion.status === "complete" ? " · Completed" : " · Abandoned");
    case "quote": return assertion.speaker + " · " + assertion.text;
    case "tentative": return "Unconfirmed · " + assertion.speaker + " · " + assertion.text;
    case "approval": return subject + " · " + assertion.decision;
    case "calendar": return subject + " · " + assertion.status;
    case "attendance": return subject + (assertion.attending ? " · Attending" : " · Not attending");
  }
}

export function count(n: number, noun: string) {
  return n + " " + noun + (n === 1 ? "" : "s");
}

export function Affected({ impact, removing }: { impact: RecordImpact; removing: boolean }) {
  const effects = [
    impact.history && count(impact.history, "conversation excerpt"),
    impact.details && count(impact.details, "detail"),
    impact.reminders && count(impact.reminders, "reminder"),
    impact.checks && count(impact.checks, "check"),
  ].filter(Boolean);
  return <>
    <p>Affected · {effects.join(", ")}</p>
    {removing && <p>Independent saved items kept · {impact.kept}</p>}
    {removing && impact.sources > 0 && <p>Source versions hidden · {impact.sources}</p>}
  </>;
}

export function ChatLossNotice() {
  return <p>This also deletes any saved chat, unsent drafts and searches in all Sam windows. You can’t undo this.</p>;
}

export function ForgetNotice() {
  return <>
    <p>Sam may hide an entire message or event. A private marker skips that version.
      The original stays at its source. New copies can appear.</p>
    <ChatLossNotice />
  </>;
}

function proposed(proposal: Proposal) {
  if (!proposal.assertion) return "Forget this detail and stop the checks that depend on it.";
  const detail = description(proposal.subject, proposal.assertion);
  return proposal.assertion.kind === "commitment" && proposal.assertion.status === "open"
    ? "Track “" + detail + "” for you." : detail;
}

function validInterval(due: Proposal["due"]) {
  return !due || (due.from < due.until && Number.isFinite(new Date(due.from).getTime()) &&
    Number.isFinite(new Date(due.until).getTime()));
}

function currentDetail({ evidence, subject }: Advisory) {
  const rows = evidence?.filter(row => row.subject === subject);
  return rows?.find(row => row.assertion.kind !== "quote" && row.assertion.kind !== "tentative") ?? rows?.[0];
}

export function memoryRows(advisories: Advisory[] = []): InboxRow[] {
  const rows: InboxRow[] = [];
  for (const memory of advisories) {
    const { id, revision, request, status, subject, proposal, evidence } = memory;
    if (!id) continue;
    if (status === "clarify") {
      rows.push({ id, revision: 0, title: "Which account did you mean?", text: "",
        note: "Choose an account in Inbox to continue.", memory });
    } else if (status === "ready" && subject && revision !== undefined) {
      if (!validInterval(proposal?.due) || evidence?.some(item =>
        !validInterval(item.due) || !Number.isFinite(new Date(item.learnedAt).getTime()) ||
        (item.originalAt !== undefined && !Number.isFinite(new Date(item.originalAt).getTime())))) {
        rows.push({ id, revision, title: subject, text: "", note: "Check the dates and ask again.",
          memory: { id, status: "blocked" } });
        continue;
      }
      const current = currentDetail(memory);
      const note = memory.nextStep || (proposal ? proposed(proposal) : current
        ? description(subject, current.assertion) : "I couldn’t find a current record for that.");
      rows.push({ id, revision, title: subject, text: request ?? "", note, memory });
    }
  }
  return rows;
}

function detailLabel(row: Citation, view: Advisory) {
  const { proposal, evidence = [] } = view;
  if (row.assertion.kind === "tentative") return "Unconfirmed";
  if (row.assertion.kind === "quote") return "Conversation";
  if (row.revision === proposal?.target) return proposal.action === "forget" ? "To forget" : "Previous detail";
  const linked = [...(proposal?.links ?? []), ...evidence.flatMap(item => item.links)];
  if (linked.some(link => link.revision === row.revision && link.kind === "requires")) return "Prerequisite";
  if (row.assertion.kind === "commitment") return "Your commitment";
  return "Saved detail";
}

export function Interval({ due }: { due: Proposal["due"] }) {
  if (!due) return null;
  const precise = due.from % 60000 !== 0 || due.until % 60000 !== 0;
  const format = precise ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Europe/Amsterdam", timeZoneName: "short" }) : date;
  return <small>{format.format(due.from)} to {format.format(due.until)}</small>;
}

function Evidence({ view, changesOnly = false }: { view: Advisory; changesOnly?: boolean }) {
  const rows = view.evidence?.filter(item => !changesOnly || view.proposal?.target === item.revision ||
    view.proposal?.links.some(link => link.revision === item.revision));
  if (!rows?.length) return null;
  return <ul class="memory-evidence">{rows.map(item =>
    <li key={item.revision}>
      <small>{detailLabel(item, view)} · <time dateTime={new Date(item.originalAt ?? item.learnedAt).toISOString()}>
        {date.format(item.originalAt ?? item.learnedAt)}</time></small>
      <p>{description(item.subject, item.assertion)}</p>
      <Interval due={item.due} />
    </li>)}</ul>;
}

const labels = {
  save: ["Review change", "Save to memory", "Save"],
  correct: ["Review correction", "Correct this detail", "Save correction"],
  forget: ["Review removal", "Forget this detail?", "Forget detail"],
} as const;

type ReviewProps = {
  view: Advisory; control: MemoryControl; done: (receipt: MemoryReceipt) => void;
};

function Review({ view, control, done }: ReviewProps) {
  const proposal = view.proposal!;
  const [preview, show] = useState<MemoryPreview | null>(null);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const serial = useRef(0);
  const reminder = proposal.followUp?.kind === "reminder";
  const [review, title, apply] = reminder ?
    ["Review reminder", "Confirm reminder", "Set reminder"] as const : labels[proposal.action];
  const forget = proposal.action === "forget";

  useLayoutEffect(() => () => { serial.current++; }, []);
  useLayoutEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => {
      show(null);
      fail("Review expired. Open this change again.");
    }, Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);

  function cancel() {
    if (preview) void control({ op: "cancel", review: preview.review }).catch(() => {});
    show(null);
  }

  async function submit() {
    if (busy) return;
    const turn = ++serial.current;
    wait(true);
    fail("");
    try {
      if (!preview) {
        const result = await control({ op: "preview", ref: proposal.ref });
        if (!result || !("review" in result)) throw Error("No review");
        if (turn === serial.current) show(result);
        else void control({ op: "cancel", review: result.review }).catch(() => {});
        return;
      }
      const receipt = await control({ op: "confirm", review: preview.review });
      if (!receipt || !("id" in receipt) || receipt.id !== view.id ||
          receipt.status !== (forget ? "forgotten" : "saved")) throw Error("No receipt");
      done(receipt);
    } catch {
      if (turn === serial.current) {
        show(null);
        fail("Couldn’t verify this change. Return to Inbox to check the latest details.");
      }
    } finally { if (turn === serial.current) wait(false); }
  }

  return <div class="source-manager memory-review">
    <button type="button" aria-disabled={busy} onClick={() => void submit()}>{review}</button>
    {error && <p role="alert">{error}</p>}
    {busy && !preview && <small role="status">Checking…</small>}
    <EditDialog open={!!preview} title={title} readOnly busy={busy} onClose={cancel}>
      {preview && <>
        <small>{view.account} · This device only</small>
        <p class="memory-change">{proposed(proposal)}</p>
        <Interval due={proposal.due} />
        {proposal.followUp?.kind === "reminder" ? <>
          {proposal.occasion && <p>{proposal.followUp.anchor?.leadMinutes} minutes before {proposal.occasion.title}.</p>}
          <p>Show one notice while Sam is open and unlocked. Quiet hours are 22:00 to 08:00 in Amsterdam.</p>
        </> : proposal.followUp && <p>{proposal.followUp.kind === "promise" ?
          "Check the Gmail thread after the promised reply time." :
          proposal.followUp.kind === "checkpoint" ? "Check back at the agreed time." :
          proposal.followUp.leadMinutes ? "Allow " + proposal.followUp.leadMinutes + " minutes for the prerequisite." :
            "The preparation time is unknown. No check is scheduled."} Checks depend on your settings in Schedule.</p>}
        {view.nextStep && <p>{view.nextStep}</p>}
        {view.reason && <small>{view.reason}</small>}
        <Evidence view={view} changesOnly />
        {proposal.impact && <Affected impact={proposal.impact} removing={forget} />}
        {forget ? <ForgetNotice /> :
          <p>Sam won’t contact anyone or change your calendar.</p>}
        <div class="source-actions">
          <button type="button" data-autofocus disabled={busy} onClick={cancel}>Cancel</button>
          <button type="button" class={forget ? "apply danger" : "apply"} disabled={busy}
            onClick={() => void submit()}>{busy ? "Saving…" : apply}</button>
        </div>
      </>}
    </EditDialog>
  </div>;
}

type QuestionProps = { sources: SourceRow[]; resolve: (answer: Located) => void };

function Question({ id, sources, resolve, control }: QuestionProps & { id: string; control: MemoryControl }) {
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  const active = sources.filter(source => source.state === "active");
  if (!active.length) return <p role="status">Resume a source in Chat to look this up.</p>;
  async function answer(source: string) {
    if (busy) return;
    wait(true);
    try {
      const result = await control({ op: "clarify", question: id, source });
      if (!result || !("status" in result) || result.status !== "located") throw Error("No answer");
      resolve(result);
    } catch { fail(true); }
    finally { wait(false); }
  }
  return <div class="source-manager">
    <div class="source-actions source-choices">
      {active.map(row => <button key={row.ref} type="button" disabled={busy}
        onClick={() => void answer(row.ref)}>{row.label}</button>)}
    </div>
    {busy && <p role="status">Checking…</p>}
    {error && <p role="alert">Couldn’t check that account. Return to Inbox for the latest request.</p>}
  </div>;
}

export function MemoryDetail({ item, control, done, sources, resolve, discuss }: QuestionProps & {
  discuss: (() => void) | undefined;
  item: InboxRow; control: MemoryControl | undefined; done: ReviewProps["done"];
}) {
  const view = item.memory!;
  if (view.status === "clarify" && control) {
    return <Question id={item.id} sources={sources} control={control} resolve={resolve} />;
  }
  const tentative = !view.nextStep && currentDetail(view)?.assertion.kind === "tentative";
  return <>
    {view.account && <h2 class="summary-label">{view.proposal ? "Suggested change" :
      tentative ? "Unconfirmed" : "From memory"} · {view.account}</h2>}
    <p class="recommend">{item.note}</p>
    {view.reason && <p class="effect">{view.reason}</p>}
    <div class="buttons memory-actions">
      {view.proposal && control && <Review key={view.proposal.ref} view={view} control={control} done={done} />}
      {discuss && <button class="discuss" onClick={discuss}>Discuss</button>}
    </div>
    {!!view.evidence?.length && <><h2 class="source-label">Sources</h2><Evidence view={view} /></>}
  </>;
}
