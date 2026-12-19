import { useState } from "preact/hooks";
import { memoryKey, type PersonalAction, type PersonalProposal, type PersonalRecord } from "../../../../assistant/personal/contract.ts";
import { matchesMemory, MemoryConnections } from "./memory-connections.js";
import { EditDialog, EditField } from "../../../shared/components/edit-dialog.js";
import { ReminderTime, RoutineReview } from "./personal-routines.js";
import { GoogleReview } from "./personal-google.js";
import { EditRow } from "../../../shared/components/edit-row.js";
import type { Chat } from "./private-chat.js";

const kinds = { fact: "Fact", preference: "Preference", "follow-up": "Follow-up" };

const reviewReason = { expired: "May be outdated", conflict: "Possible conflict" };

function useAction(act: PersonalAction) {
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  async function run(...args: Parameters<PersonalAction>) {
    if (busy) return false;
    wait(true);
    fail("");
    try {
      await act(...args);
      return true;
    } catch {
      fail(args[0] === "unlink" ? "Couldn’t remove links. Reopen this memory to review its current links." : "Couldn’t save the change. Try again.");
      return false;
    } finally {
      wait(false);
    }
  }
  return { busy, error, run };
}

export function ProposalReview({ proposal, act, timeZone }: { timeZone: string; proposal: PersonalProposal; act: PersonalAction }) {
  const { busy, error, run } = useAction(act);
  if (proposal.kind === "google") return <GoogleReview proposal={proposal} timeZone={timeZone} act={act} />;
  const reminder = proposal.kind === "reminder";
  const routine = proposal.kind === "routine";
  const connection = !routine && !reminder && proposal.connection;
  const label = connection ? "Review connection" : routine ? "Review recurring check" : reminder ? "Review reminder" : "Review memory";
  const replacement = !routine && !reminder && proposal.replace ? proposal : null;
  const save = connection ? (connection.action === "add" ? "Add connection" : "Remove connection") : routine ? (proposal.renew ? "Renew check" : proposal.replace ? "Update check" : "Schedule check") : reminder ? "Set reminder" : replacement ? "Update" : "Save";
  return <section class="proposal-review" aria-label={label}>
    {connection ? <><p><strong>{connection.link.subject.name}</strong> → {connection.link.relation} → <strong>{connection.link.object.name}</strong></p>
      {connection.context?.map(item => <p key={item.id}><strong>{item.name}</strong> · {item.text}</p>)}
      <small>Source memory</small></> : replacement ? null : routine ? <RoutineReview proposal={proposal} timeZone={timeZone} /> :
      <small>{reminder ? <ReminderTime due={proposal.due} timeZone={timeZone} /> : kinds[proposal.kind]}</small>}
    {reminder && <small>{proposal.quiet ? "During quiet hours. No alert will appear." :
      proposal.desktop ? "Alert in Sam or through macOS" : "Alert in the active Sam window"}</small>}
    {replacement && <><small>Current · {kinds[replacement.previousKind ?? replacement.kind]}</small>
      <p>{replacement.previous}</p><small>Proposed · {kinds[replacement.kind]}</small></>}
    <p>{proposal.text}</p>
    <div class="buttons">
      <button disabled={busy} onClick={() => void run("confirm", proposal.ref)}>
        {save}
      </button>
      <button disabled={busy} onClick={() => void run("cancel", proposal.ref)}>Cancel</button>
    </div>
    {error && <small role="alert">{error}</small>}
  </section>;
}

type Props = {
  records: PersonalRecord[];
  timeZone: string;
  act: PersonalAction;
  conversations: NonNullable<Chat["conversations"]>;
  navigate: (id: string) => void;
};

function Editor({ record, act, records, conversations, navigate, date, close }: Omit<Props, "timeZone"> & {
  record: PersonalRecord;
  date: Intl.DateTimeFormat;
  close: () => void;
}) {
  const source = conversations.find(row => row.id === record.chatId);
  const related = records.filter(row => record.chatId && row.chatId === record.chatId && row.ref !== record.ref);
  const [draft, change] = useState(record.text);
  const [version] = useState(record.linkVersion);
  const { busy, error, run } = useAction(act);
  const dirty = draft !== record.text;
  async function save() {
    if (!dirty || !draft.trim()) return;
    if (await run("correct", record.ref, draft)) close();
  }
  return <EditDialog open title={kinds[record.kind]} onClose={close} dirty={dirty}
    busy={busy} error={error} primaryLabel="Save correction" onSubmit={save}
    destructive={{
      label: "Forget…", confirmLabel: "Forget", confirmText: "Forget this item? Chat history stays unchanged.",
      onConfirm: async () => { if (await run("forget", record.ref)) close(); },
    }}>
    <EditField label="Saved text" htmlFor="saved-memory">
      <textarea id="saved-memory" rows={3} maxLength={1024} required disabled={busy} value={draft}
        onInput={event => change(event.currentTarget.value)} />
    </EditField>
    {record.review ? <div class="memory-source">
      <small>{reviewReason[record.review]}</small>
      <button type="button" disabled={dirty || busy} onClick={async () => {
        if (await run("keep", record.ref)) close();
      }}>Keep current</button>
    </div> : !!record.links?.length && <div class="memory-source">
      <button type="button" disabled={dirty || busy} onClick={async () => {
        if (await run("unlink", record.ref, version)) close();
      }}>Remove links</button>
    </div>}
    {source && <div class="memory-source">
      <small>Original chat</small>
      <button type="button" disabled={dirty || busy} onClick={() => navigate(source.id)}>{source.title}</button>
    </div>}
    {!!record.history?.length && <section>
      <h3>Previous versions</h3>
      {record.history.map(version => <p key={version.at}>{version.text}
        <small>{kinds[version.kind]} · {date.format(version.at)}</small>
      </p>)}
    </section>}
    {!!related.length && <section>
      <h3>From the same chat</h3>
      {related.map(row => <p key={row.ref}>{row.text}</p>)}
    </section>}
  </EditDialog>;
}

const groups = [
  ["review", "Needs review"], ["fact", "Facts"], ["preference", "Preferences"], ["follow-up", "Follow-ups"], ["completed", "Completed"],
] as const;

export function PersonalMemory({ records, timeZone, act, conversations, navigate }: Props) {
  const [selected, select] = useState<string | null>(null);
  const [query, search] = useState("");
  const [filter, choose] = useState("");
  const { busy, error, run } = useAction(act);
  const date = new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: "medium", timeStyle: "short" });
  const active = records.find(row => row.ref === selected);
  const titles = new Map(conversations.map(row => [row.id, row.title]));
  const term = memoryKey(query);
  const [reset, resetView] = useState(0);
  const [view, setView] = useState<"Graph" | "List">("Graph");
  const matches = records.filter(row => matchesMemory(row, term));
  const sections = groups.flatMap(([kind, title]) => {
    if (filter && kind !== filter) return [];
    const rows = matches.filter(row => (row.review ? "review" : row.completed === undefined ? row.kind : "completed") === kind);
    return rows.length ? [{ title, rows }] : [];
  });
  const rows = sections.flatMap(section => section.rows);
  const review = rows.filter(row => row.review).length;
  function applyFilter(kind: string) {
    choose(kind);
    if (kind === "review" || kind === "completed") setView("List");
  }
  return <div class="flow day"><div class="content records source-manager personal-memory">
    <div class="memory-heading">
      <h1>Memory</h1>
      {view === "Graph" && !!rows.length && <button type="button" aria-label="Reset view" title="Reset view"
        onClick={() => resetView(reset + 1)}>↺</button>}
      <div role="group" aria-label="Memory view">
        {(["Graph", "List"] as const).map(mode => <button key={mode} type="button" data-view={mode}
          aria-pressed={view === mode} onClick={() => {
            if (mode === "Graph" && (filter === "review" || filter === "completed")) choose("");
            setView(mode);
          }}>{mode}</button>)}
      </div>
    </div>
    {!!records.length && <div class="memory-tools">
      <input type="search" aria-label="Search memory" placeholder="Search memory" value={query}
        onInput={event => search(event.currentTarget.value)} />
      <select aria-label="Filter memory" value={filter} onChange={event => applyFilter(event.currentTarget.value)}>
        <option value="">All memories</option>
        {groups.map(([kind, title]) => <option key={kind} value={kind}>{title}</option>)}
      </select>
    </div>}
    {view === "Graph" && !!review && <button class="memory-review-link" type="button"
      onClick={() => applyFilter("review")}>Needs review · {review}</button>}
    {view === "Graph" && !!rows.length && <MemoryConnections key={JSON.stringify([query, filter, reset])}
      rows={rows} titles={titles} date={date} edit={select} />}
    {!sections.length && <p role="status">{records.length ? "No matching memories" : "No saved memories"}</p>}
    {error && <p role="alert">{error}</p>}
    {view === "List" && sections.map(({ title, rows }) => <section key={title}>
      <h2>{title}</h2>
      {rows.map(row => {
        const origin = (row.chatId && titles.get(row.chatId)) || "Chat";
        const changed = Math.max(row.at, row.completed ?? row.at);
        const stamp = new Date(changed).toLocaleDateString(undefined, { timeZone, dateStyle: "medium" });
        return <EditRow key={row.ref} label={row.text} disabled={busy}
          hintId={`memory-${row.ref}`} hint={<><span>{row.review ? reviewReason[row.review] : origin}</span> · <time title={date.format(changed)} dateTime={new Date(changed).toISOString()}>{stamp}</time></>}
          onOpen={() => select(row.ref)}
          aside={!row.review && row.kind === "follow-up" && row.completed === undefined &&
            <button type="button" disabled={busy} onClick={() => void run("complete", row.ref)}>Complete</button>} />;
      })}
    </section>)}
    {active && <Editor key={active.ref} record={active} records={records} date={date} act={act}
      conversations={conversations} navigate={navigate} close={() => select(null)} />}
  </div></div>;
}
