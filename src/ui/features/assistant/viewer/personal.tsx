import { DriveSettingsPanel } from "./drive-settings.js";
import type { DriveInput, DriveResponse } from "../../../../shared/assistant-drive.ts";
import type { SlackInput, SlackResponse } from "../../../../shared/assistant-slack.ts";
import type { BriefingControl } from "../../../../shared/assistant-briefing.ts";
import { KnowledgeSettings } from "./knowledge-settings.js";
import type { KnowledgeControl } from "../../../../shared/assistant-knowledge.ts";
import { TicketPanel, TicketOriginLinks } from "./ticket-panel.js";
import type { TicketControl } from "../../../../shared/assistant-tickets.ts";
import { EngineeringSettings } from "./engineering-settings.js";
import type { EngineeringControl } from "../../../../shared/assistant-engineering.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { inboxCount, type PersonalAction, type PersonalProfile } from "../../../../assistant/personal/contract.ts";
import type { ViewerSnapshot } from "../../../../assistant/service/protocol.ts";
import { useSidebar } from "./sidebar.js";
import { TodayComposer } from "./today.js";
import { PersonalMemory, ProposalReview } from "./personal-memory.js";
import { GoogleReceipt } from "./personal-google.js";
import { DiscussionHeader, PersonalInbox } from "./personal-inbox.js";
import { Icon, InboxButton, Sun } from "../topic.js";
import { ChatRemoval, Composer, Transcript, useChatTurn, type Send } from "./conversation.js";
import { PersonalNotice } from "./notice-link.js";
import { PersonalSchedule } from "./personal-schedule.js";
import { ChatList, DeleteChat } from "./chat-list.js";
import { usePrivateChat, type Chat } from "./private-chat.js";
import type { Change, ClearChat, ReportNotice } from "./session.js";
import "./personal.css";

type Props = {
  initialPage?: "chat" | "today";
  engineering?: EngineeringControl;
  briefings?: BriefingControl;
  slack?: (input: SlackInput) => Promise<SlackResponse>;
  drive?: (input: DriveInput) => Promise<DriveResponse>;
  knowledge?: KnowledgeControl;
  tickets?: TicketControl;
  profile: PersonalProfile;
  chat: NonNullable<ViewerSnapshot["sampleChat"]>;
  send: Send;
  change?: Change;
  act?: PersonalAction;
  report?: ReportNotice;
  clearChat: ClearChat;
};

export function PersonalReader({ initialPage = "chat", profile, chat, send, change, clearChat, act, report, drive, slack, engineering, knowledge, briefings, tickets }: Props) {
  const privateChat = usePrivateChat(chat, change, send);
  const personal = chat.id && change ? privateChat : undefined;
  const [deletion, reviewDeletion] = useState<NonNullable<Chat["conversations"]>[number] | null>(null);
  const [error, reportError] = useState("");
  const [target, focus] = useState("");
  const [capture, setCapture] = useState(false);
  const [page, show] = useState<"chat" | "inbox" | "schedule" | "memory" | "today" | "chats" | "engineering" | "knowledge" | "drive" | "tickets">(initialPage);
  const [ticketSource, setTicketSource] = useState<{ chatId?: string; inboxRef?: string; excerpt?: string }>({});
  function openTicket(inboxRef?: string, inboxExcerpt?: string) {
    const excerpt = inboxRef ? inboxExcerpt : window.getSelection()?.toString().trim().slice(0, 4000);
    setTicketSource({ ...(inboxRef ? { inboxRef } : chat.id ? { chatId: chat.id } : {}), ...(excerpt && { excerpt }) });
    show("tickets");
  }
  const [briefingRequest, draftBriefing] = useState("");
  const composer = personal && briefings && profile.briefings && !chat.topic ? {
    ...personal,
    async submit(text: string, edit?: string) {
      if (!edit && /^(?:brief me|send me (?:a |my )?(?:engineering )?briefing) (?:every weekday|weekdays|monday (?:to|through) friday)\b/i.test(text.trim())) {
        draftBriefing(text.trim());
        show("schedule");
        return true;
      }
      return personal.submit(text, edit);
    }
  } : personal;
  const memory = page === "memory";
  const [topic, link] = useState<{ id: string; revision: number } | null>(null);
  const items = profile.inbox ?? [];
  const enabled = !!profile.slack || !!profile.briefings || initialPage === "today" || !!chat.topic || profile.monitoring !== undefined || items.length > 0 || profile.reminders !== undefined;
  const inbox = enabled && page === "inbox";
  const schedule = enabled && page === "schedule";
  const today = page === "today";
  useEffect(() => { if (!today) setCapture(false); }, [today]);
  const chats = page === "chats";
  const previous = useRef<string | undefined>(undefined);
  const [opening, waitFor] = useState<{ topic: string } | { fresh: true } | { id: string } | null>(null);
  const blank = !chat.topic && !chat.turns.length && !chat.earlier?.length && !chat.draft && !personal?.pending && !personal?.text &&
    !chat.conversations?.some(row => row.id === chat.id);
  const ready = opening && ("topic" in opening ? chat.topic === opening.topic
    : "id" in opening ? chat.id === opening.id
    : blank);
  useEffect(() => {
    if (personal && !chat.topic) previous.current = chat.id;
    if (ready) waitFor(null);
  }, [chat.id, chat.topic, ready]);
  const waiting = opening && !ready;
  const openingDiscussion = !!opening && "topic" in opening && !ready;
  const chatting = page === "chat" && !waiting;
  const item = items.find(row => row.ref === chat.topic);
  const discussion = personal && chatting && chat.topic;
  const withdrawn = personal && chat.topic && !item;
  const discussions = new Set<string>();
  for (const row of chat.conversations ?? []) if (row.topic) discussions.add(row.topic);
  if (chat.topic) discussions.add(chat.topic);

  async function navigate(destination: string, ref?: string) {
    reportError("");
    if (destination === "capture") {
      setCapture(true);
      show("today");
      requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.composer input[aria-label="Message Sam"]')?.focus());
      return;
    }
    setCapture(false);
    if (destination.startsWith("review-delete:")) {
      const row = chat.conversations?.find(item => item.id === destination.slice("review-delete:".length));
      if (row && !document.querySelector("dialog[open]")) reviewDeletion(row);
      return;
    }
    if (destination === "memory") { show(act ? "memory" : initialPage); return; }
    if (destination === "today" || destination === "chats" || destination === "inbox" || destination === "schedule") {
      show(destination);
      return;
    }
    if (personal?.error) { show("chat"); return; }
    show("chat");
    if (!personal) return;
    if (!ref && (destination === "blank" || destination === "new") && blank) return;
    const id = destination === "new" || destination === "blank" ? undefined : destination;
    if (!ref && id && id === chat.id) return;
    waitFor(ref ? { topic: ref } : id ? { id } : { fresh: true });
    try {
      await personal.run(ref ? { action: "discuss", target: ref }
        : id ? { action: "select", target: id } : { action: "new" });
    } catch {
      waitFor(null);
      show(page);
      reportError("Couldn’t open this conversation. Check the latest changes and try again.");
    }
  }
  const collapsed = useSidebar({ chat, dashboard: profile.dashboard,
    selected: page === "chat" ? (blank ? "blank" : chat.id ?? "new") : page, onNavigate: navigate });
  const conversation = useRef<HTMLDivElement>(null);
  const focusNew = useRef(false);
  useLayoutEffect(() => {
    if (chatting && focusNew.current) {
      focusNew.current = false;
      conversation.current?.querySelector<HTMLInputElement>(".composer input")?.focus();
    }
  }, [chatting]);
  const turn = useChatTurn(chat);
  const history = !!(chat.turns.length || chat.earlier?.length);
  return <main class="sam private personal" data-home={initialPage === "today" && collapsed === false} data-today={today}>
    {personal && deletion && <DeleteChat row={deletion} run={personal.run} close={() => reviewDeletion(null)} />}
    <header class="top">
      {memory && initialPage === "chat" ? <button onClick={() => show("chat")}><Icon name="arrow-left" />Chat</button> :
      initialPage === "today" && !today ? <button onClick={() => show("today")}><Icon name="arrow-left" />Today</button> :
      <div class="byline"><Sun /><b>{today ? "Today" : "Sam"}</b>
        {today && <small>{new Date().toLocaleDateString("en-GB", {
          timeZone: profile.timeZone, weekday: "long", day: "numeric", month: "long",
        })}</small>}</div>}
      <div class="chat-tools">
        {!personal && history && chat.revision !== undefined &&
          <ChatRemoval compact key={chat.revision} revision={chat.revision} control={clearChat} />}
        {tickets && page === "chat" && <button onClick={() => openTicket()}>Project ticket</button>}
        {((drive && profile.drive) || (knowledge && profile.knowledge) || (engineering && profile.engineering)) &&
          <details class="private-sources" key={page}>
            <summary>Sources</summary>
            <div class="buttons">
              {drive && profile.drive && <button aria-pressed={page === "drive"} onClick={() => show("drive")}>Google Drive</button>}
              {knowledge && profile.knowledge && <button aria-pressed={page === "knowledge"} onClick={() => show("knowledge")}>Project knowledge</button>}
              {engineering && profile.engineering && <button aria-pressed={page === "engineering"} onClick={() => show("engineering")}>Project access</button>}
            </div>
          </details>}
        {["drive", "knowledge", "engineering"].includes(page) && <button onClick={() => show("chat")}>Chat</button>}
        {act && !memory && <button class="memory-link" onClick={() => show("memory")}>Memory</button>}
      </div>
    </header>
    {enabled && <nav aria-label="Assistant">
      {initialPage === "today" ? <button aria-pressed={today} onClick={() => show("today")}><Sun />Today</button> :
      <button aria-pressed={!memory && !inbox && !schedule && !discussion && !openingDiscussion} onClick={() => void navigate(previous.current ?? "new")}><Icon name="reply" />Chat</button>}
      <InboxButton count={inboxCount(profile)} selected={inbox || !!discussion || (!schedule && openingDiscussion)} onClick={() => show("inbox")} />
      <button aria-pressed={schedule} onClick={() => { focus(""); show("schedule"); }}><Icon name="clock" />Schedule</button>
      {personal && <button aria-label="All chats" aria-pressed={chats} onClick={() => show("chats")}><Icon name="reply" />Chats</button>}
      {personal && <button aria-label="New chat" onClick={() => void navigate("new")}><Icon name="plus" />New</button>}
    </nav>}
    {report && <PersonalNotice profile={profile} report={report} open={id => { focus(id); show("schedule"); }} />}
    <div class="workspace"><div class="conversation" ref={conversation}>
      {discussion && <DiscussionHeader key={discussion} item={item} back={() => show("inbox")} />}
      {personal && (chats || chatting && !discussion) && <ChatList remove={reviewDeletion} standalone={initialPage !== "today"} history={chats} navigate={navigate} flush={personal.flush} key={chat.id} chat={chat}
        saved={history || !!chat.conversations?.some(row => row.id === chat.id)}
        active={!!(personal.text || personal.pending || personal.failed)}
        run={personal.run} clearChat={clearChat} />}
      {waiting && page === "chat" && <small role="status">Opening conversation…</small>}
      {error && <small role="alert">{error}</small>}
      {(!personal || chatting) && <div class="flow thread-scroll" tabIndex={0} hidden={!chatting} onScroll={event => personal?.scroll(event.currentTarget)}><div class="content thread">
        {!chat.topic && !history && !profile.receipt && !profile.proposal && !turn?.pending && !personal?.pending && <h1>How can I help?</h1>}
        <Transcript formatted records={profile.records} personal={withdrawn ? undefined : personal} key={chat.id} {...chat} {...(personal && { position: personal.position })} pending={personal?.pending ?? turn?.pending} visible={chatting} />
        {tickets && chatting && <TicketOriginLinks control={tickets} chatId={chat.id} />}
        {profile.receipt && <GoogleReceipt receipt={profile.receipt} timeZone={profile.timeZone} {...(act && { act })} />}
        {chatting && act && !personal?.pending && profile.proposal &&
          <ProposalReview key={profile.proposal.ref} timeZone={profile.timeZone} proposal={profile.proposal} act={act} />}
      </div></div>}
      {page === "tickets" && tickets && <TicketPanel control={tickets} {...ticketSource} close={() => show("chat")} />}
      {page === "drive" && drive && profile.drive && <DriveSettingsPanel settings={profile.drive} command={drive} />}
      {page === "knowledge" && knowledge && profile.knowledge && <KnowledgeSettings settings={profile.knowledge} control={knowledge} />}
      {page === "engineering" && engineering && profile.engineering && <EngineeringSettings settings={profile.engineering} control={engineering} />}
      {memory && act && <PersonalMemory records={profile.records ?? []} timeZone={profile.timeZone} act={act}
        conversations={personal ? chat.conversations ?? [] : []} navigate={navigate} />}
      {enabled && <div class="flow day" hidden={!today && !inbox && !schedule}>
        <PersonalInbox slack={slack} open={today ? () => show("inbox") : undefined} visible={inbox || today} discussions={discussions} profile={profile} act={act} ticketControl={tickets} ticket={tickets ? (id, excerpt) => openTicket(id, excerpt) : undefined} discuss={id => {
          if (personal) return void navigate("new", id);
          link({ id, revision: 1 });
          show("chat");
        }} />
        {(today || schedule) && <PersonalSchedule request={briefingRequest} consume={() => draftBriefing("")} briefings={briefings} open={today ? ref => { focus(ref ?? ""); show("schedule"); } : undefined} profile={profile} target={target} act={act} />}
      </div>}
      {today && personal && <TodayComposer key={capture ? "capture" : "today"} chat={chat} personal={personal} capture={capture}
        cancelCapture={() => { setCapture(false); show("chat"); }} open={() => {
        setCapture(false);
        focusNew.current = true;
        show("chat");
      }} />}
      {(!personal || chatting) && <Composer key={chat.id} sample={personal ? undefined : turn} personal={composer} visible={chatting} send={send}
        topic={chat.topic ? { id: chat.topic, revision: 1 } : topic} clear={() => link(null)}
        items={items.map(item => ({
          id: item.ref, revision: 1, subject: item.title, account: item.source.account,
        }))} />}
    </div></div>
  </main>;
}
