import { Records } from "./records.js";
import { NoticeLink } from "./notice-link.js";
import { Reminders, NoticeLog } from "./reminders.js";
import { DecisionDetail, History } from "./decision.js";
import { CheckStatus, FollowDetail, ScheduleChecks } from "./checks.js";
import { Sources } from "./sources.js";
import { Coverage, SourceTime } from "./source-status.js";
import { Agenda, calendarName, EventTime } from "./agenda.js";
import { MemoryDetail, memoryRows, type InboxRow } from "./memory.js";
import { ChatRemoval, Composer, Transcript, useChatTurn, type Send } from "./conversation.js";
import type { Topic } from "../../../../assistant/service/memory/advisory.ts";
import type { CheckControl, ClearChat, Control, RecordControl, MemoryControl, ReaderSnapshot, ReportNotice } from "./session.js";
import type { MemoryReceipt } from "../../../../assistant/service/memory-controls.ts";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ViewerItem } from "../../../../assistant/service/protocol.ts";
import { BackToInbox, BriefLink, Icon, InboxButton, Sun, Summary } from "../topic.js";

function title(item: ViewerItem) {
  if (item.title) return item.title;
  const first = item.text.trim().split("\n", 1)[0]!.trim();
  if (!first && item.provenance?.resource === "mailbox") return "Message in Gmail";
  return first.length > 72 ? first.slice(0, 71) + "…" : first;
}

function source(item: ViewerItem) {
  const text = item.text.trim();
  if (item.provenance) return text || "No excerpt available.";
  const rest = text.slice(title(item).length).trim();
  return rest && text.startsWith(title(item) + "\n") ? rest : text;
}

function Preview({ item }: { item: InboxRow }) {
  if (item.decision) return <small>Gmail and Calendar · {item.decision.account}</small>;
  if (item.followUp) return <small>{item.followUp.kind === "reminder" ? "Reminder" : "Follow-up"} · {item.followUp.account}</small>;
  if (item.memory) return <small>{item.memory.account || "Account needed"}</small>;
  if (item.provenance && item.provenance.resource !== "mailbox") return <EventTime event={item.provenance} />;
  if (item.provenance?.resource === "mailbox") {
    const { received } = item.provenance;
    return <small>Gmail{received && <> · <SourceTime value={received} /></>}</small>;
  }
  const [, ...lines] = item.text.trim().split("\n");
  const excerpt = lines.join(" ").trim();
  if (!excerpt || excerpt === title(item)) return null;
  return <small>{excerpt.length > 100 ? excerpt.slice(0, 99) + "…" : excerpt}</small>;
}

type Selection = Pick<ViewerItem, "id" | "revision"> & { memory: boolean };
type Props = { snapshot: ReaderSnapshot; control?: Control; memory?: MemoryControl;
  records?: RecordControl; checks?: CheckControl; send?: Send; clearChat?: ClearChat; notify?: ReportNotice };

export function Reader({ snapshot, clearChat, control, records, memory, send, checks, notify }: Props) {
  const sample = useChatTurn(snapshot.sampleChat);
  const hasTurns = !!(snapshot.sampleChat?.turns.length || snapshot.sampleChat?.earlier?.length);
  const items: InboxRow[] = [...memoryRows(snapshot.advisories).reverse(), ...snapshot.items];
  const [chat, showChat] = useState(true);
  const [topic, attach] = useState<Topic | null>(null);
  const [agenda, showAgenda] = useState(false);
  const [query, search] = useState("");
  const [choice, choose] = useState<Selection | null>(null);
  const [receipt, received] = useState<(MemoryReceipt & { reminder?: boolean }) | null>(null);
  const [outcome, report] = useState("");
  const saved = choice?.memory && receipt?.id === choice.id ? receipt : null;
  const selected = items.find(row => row.id === choice?.id && row.revision === choice.revision && !!row.memory === choice.memory);
  const prior = choice && snapshot.history?.find(row => row.id === choice.id && row.revision === choice.revision);
  const matches = items.filter(item => title(item).toLowerCase().includes(query.trim().toLowerCase()));
  const briefing = matches.filter(item => item.decision && snapshot.digest?.items.some(entry =>
    entry.id === item.id && entry.revision === item.revision));
  const grouped = briefing.length ? [...matches.filter(item => !briefing.includes(item)), ...briefing] : matches;
  const count = items.length;
  const reminder = topic && items.find(row => {
    const plan = row.memory?.proposal?.followUp;
    return plan?.kind === "reminder" && plan.anchor?.id === topic.id && plan.anchor.revision === topic.revision;
  });
  const first = reminder || (topic && items.find(row => row.id === topic.id && row.revision === topic.revision)) || items[0];
  const answer = snapshot.discussion;
  const discussing = answer && first && first.id === answer.topic.id && first.revision === answer.topic.revision;
  const topics = [...snapshot.advisories ?? [], ...items.flatMap(row => row.decision ?
    [{ id: row.id, revision: row.revision, subject: title(row), account: row.decision.account, continuing: true }] : [])];
  const monitored = !!(snapshot.coverage?.length || snapshot.reviews?.length || snapshot.history?.length);
  const missed = snapshot.notices?.filter(n => n.state === "expired" || n.state === "uncertain").length ?? 0;
  const original = selected?.followUp?.reference ? items.find(item =>
    item.provenance?.reference === selected.followUp!.reference && item.provenance?.revision === selected.followUp!.sourceRevision) : undefined;
  const toggle = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    if (!snapshot.clearing) return;
    previous.current = null;
    search("");
    attach(null);
    showAgenda(false);
    report("");
  }, [snapshot.clearing]);

  function schedule(open: boolean) {
    showAgenda(open);
    if (!open) toggle.current?.focus();
  }

  useLayoutEffect(() => {
    if (!agenda) return;
    close.current?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) schedule(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [agenda]);

  useLayoutEffect(() => {
    if (chat || agenda) return;
    if (choice) detail.current?.focus();
    else if (previous.current?.isConnected) previous.current.focus({ preventScroll: true });
    else list.current?.focus({ preventScroll: true });
  }, [chat, choice, !!selected, saved, snapshot.clearing]);

  function open({ id, revision, memory }: InboxRow, button: HTMLButtonElement | null) {
    report("");
    previous.current = button;
    showChat(false);
    choose({ id, revision, memory: !!memory });
  }

  function discuss({ id, revision }: InboxRow) {
    attach({ id, revision });
    showAgenda(false);
    showChat(true);
  }

  if (snapshot.clearing) return <main class="sam private loading"><p role="status">Refreshing…</p></main>;
  const coverage = <Coverage {...snapshot} />;
  const inChat = (hasTurns || !!sample?.pending) && !topic;
  const incomplete = snapshot.health.mode === "blocked" || snapshot.coverage?.some(row => row.gap) ||
    snapshot.sources?.some(row => row.google?.reauthorize);
  const event = selected?.provenance?.resource !== "mailbox" ? selected?.provenance : undefined;

  return <main class="sam private">
    <header class="top">
      <strong>Sam</strong>
      <nav aria-label="Assistant">
        <button aria-pressed={chat && !agenda} onClick={() => { showAgenda(false); showChat(true); }}><Icon name="reply" />Chat</button>
        <InboxButton count={count} selected={!chat && !agenda} onClick={() => {
          if (!chat && !agenda) choose(null);
          showAgenda(false);
          showChat(false);
        }} />
        <button ref={toggle} aria-expanded={agenda} aria-controls="schedule" onClick={() => schedule(!agenda)}><Icon name="clock" />Schedule</button>
      </nav>
    </header>
    {notify && <NoticeLink snapshot={snapshot} report={notify} open={item => {
      showAgenda(false);
      open(item, null);
    }} />}
    <div class={agenda ? "workspace agenda" : "workspace"}>
      <div class="conversation">
        <div class="flow" hidden={!chat}><div class={inChat ? "content thread" : "content brief"}>
          {!inChat && first?.memory?.request && <p class="question">{first.memory.request}</p>}
          {!inChat && discussing && <p class="question">{answer.text}</p>}
          <div class="byline"><Sun /><div><b>Sam</b>
            {snapshot.sampleChat && <small id="sample-context">Splash · Sample data only · Leave out personal details</small>}
          </div></div>
          {!inChat && <>
            {!!snapshot.digest && !topic && !first?.memory && <small class="briefing-label">
              Morning briefing · {snapshot.digest.items.length} routine {snapshot.digest.items.length === 1 ? "update" : "updates"}
            </small>}
            <h1>{first ? title(first) : missed ? "Check your reminders" : monitored ? "No suggestions yet" : "Start with a sample"}</h1>
            {first ? <>
              <p class="lead">{discussing ? answer.answer : first.note}</p>
              <BriefLink label={first.memory?.status === "clarify" ? "Choose in Inbox" : "Review in Inbox"}
                count={count} onClick={() => open(first, null)} />
            </> : !monitored && !missed && <p class="lead">Submit a sample update from the local worker to review it here.</p>}
          </>}
          {missed > 0 && <button class="check-link" onClick={() => { choose(null); showChat(false); }}>
            {missed} {missed === 1 ? "reminder" : "reminders"} missed or unconfirmed
          </button>}
          {!inChat && snapshot.reviews?.map(row => <CheckStatus key={row.ref} row={row} />)}
          {(!inChat || incomplete) && coverage}
          <div class={snapshot.sampleChat ? "chat-tools" : undefined}>
            {chat && !agenda && records && <Records snapshot={snapshot} control={records} />}
            {control && !!snapshot.sources?.length && <Sources rows={snapshot.sources} control={control} />}
            {chat && !agenda && clearChat && snapshot.sampleChat?.revision !== undefined && hasTurns &&
              <ChatRemoval key={snapshot.sampleChat.revision} revision={snapshot.sampleChat.revision} control={clearChat} />}
          </div>
          {snapshot.sampleChat && <Transcript {...snapshot.sampleChat} pending={sample?.pending} visible={chat && !agenda} />}
        </div></div>
        <div class="flow" ref={list} tabIndex={-1} hidden={chat || !!choice}><div class="content">
          <h1>Inbox</h1>
          <NoticeLog notices={snapshot.notices} />
          {!choice && outcome && <p role="status">{outcome}</p>}
          <input type="search" autoComplete="off" aria-label="Search Inbox" placeholder="Search Inbox" value={query}
            onInput={event => search(event.currentTarget.value)} />
          <ul class="queue">{grouped.map(item => <li key={(item.memory ? "memory/" : "item/") + item.id}>
            {item === briefing[0] && <h2 class="summary-label">Morning briefing · 08:30</h2>}
            <button aria-label={title(item)} onClick={event => open(item, event.currentTarget)}>
              <Icon name="inbox" /><span><b>{title(item)}</b><Preview item={item} /></span><Icon name="chevron-right" />
            </button>
          </li>)}</ul>
          {!matches.length && (!!count || !missed) && <p role="status">{count ? "No matching titles." :
            monitored ? "No suggestions yet." : "Waiting for a sample update from the local worker."}</p>}
          <History entries={snapshot.history} />
          {coverage}
        </div></div>
        {choice && <div class="flow" ref={detail} tabIndex={-1} hidden={chat}><div class="content focused-task">
          <BackToInbox count={count} onClick={() => choose(null)} />
          {saved ? <p role="status">{saved.status === "forgotten" ? "Forgotten. Linked suggestions and checks have stopped." :
            saved.reminder ? "Reminder saved. Manage it in Schedule." : "Saved on this device."}</p> : selected ? <article class="reading">
            <h1>{title(selected)}</h1>
            {selected.decision ? <>
              {outcome && <p role="status">{outcome}</p>}
              <DecisionDetail key={selected.id + "/" + selected.revision} item={selected}
                control={chat || agenda ? undefined : checks}
                discuss={snapshot.conversation && send ? () => discuss(selected) : undefined}
                done={action => {
                  report(action === "edit" ? "Private draft saved." : action === "defer" ? "Snoozed for one hour." :
                    "Private rating saved.");
                  choose(current => current?.id === selected.id && current.revision === selected.revision ?
                    action === "edit" ? { ...current, revision: current.revision + 1 } : null : current);
                }} />
            </> : selected.followUp ? <FollowDetail key={selected.id} item={selected}
              control={chat || agenda ? undefined : checks} original={original}
              done={action => {
                report(action === "handled" ? "Marked complete." : action === "snooze" ? "Snoozed for one hour." :
                  action === "dismiss" ? "Suggestion dismissed." : action === "abandon" ? "Tracking stopped." : "Commitment forgotten.");
                choose(current => current?.id === selected.id && current.revision === selected.revision ? null : current);
              }} /> : selected.memory ? <MemoryDetail item={selected} control={chat || agenda ? undefined : memory}
              discuss={snapshot.conversation && send && selected.memory.status === "ready" ? () => discuss(selected) : undefined}
              done={result => received({ ...result, reminder: selected.memory?.proposal?.followUp?.kind === "reminder" })}
              sources={snapshot.sources ?? []} resolve={({ id, revision }) =>
                choose(current => current?.memory && current.id === selected.id ? { id, revision, memory: true } : current)} /> : <>
              <Summary heading={event ? calendarName(event.resource) : selected.provenance ? "Gmail" : "Sources"}>{selected.note}</Summary>
              {event && <EventTime event={event} detail />}
              {selected.provenance?.received && <small>Received <SourceTime value={selected.provenance.received} /></small>}
              <p class="source">{source(selected)}</p>
            </>}
            {!chat && !agenda && records && (selected.memory || selected.decision || selected.followUp) &&
              <Records snapshot={snapshot} control={records} context={selected} />}
          </article> : prior?.state === "withdrawn" ? <section role="status">
            <h1>Suggestion withdrawn</h1>
            <p>{prior.reason}.</p>
            <p class="effect">Sam made no calendar changes. No rating was saved.</p>
          </section> : <p role="status">{prior ? prior.reason + "." :
            "This item changed or was withdrawn. Return to Inbox for the latest version."}</p>}
          {selected?.followUp?.through && snapshot.coverage?.length === 1 && !snapshot.coverage[0]?.gap ? null : coverage}
        </div></div>}
        {snapshot.conversation && send && <Composer sample={sample} visible={chat} items={topics} send={send}
          describedBy={snapshot.sampleChat ? "sample-context" : undefined} topic={topic} clear={() => attach(null)} />}
      </div>
      <aside id="schedule" aria-label="Schedule">
        <div class="between"><h2>Schedule</h2><button ref={close} aria-label="Close Schedule" onClick={() => schedule(false)}><Icon name="x" /></button></div>
        {snapshot.reviews?.map(row => <ScheduleChecks key={row.ref} row={row} control={agenda ? checks : undefined} />)}
        <Reminders notices={snapshot.notices} checks={agenda ? checks : undefined} />
        <Agenda snapshot={snapshot} open={agenda} />
      </aside>
    </div>
  </main>;
}
