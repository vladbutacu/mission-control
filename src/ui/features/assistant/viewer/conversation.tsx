import type { PersonalRecord } from "../../../../assistant/personal/contract.ts";
import type { ActivitySurface } from "../../../../shared/assistant-visual.ts";
import type { ComponentChildren } from "preact";
import { Reply } from "./reply.js";
import { useMessageEdit } from "./message-edit.js";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { EditDialog } from "../../../shared/components/edit-dialog.js";
import type { usePrivateChat } from "./private-chat.js";
import type { Address, ClearChat } from "./session.js";
import type { Message } from "../../../../assistant/service/discussion.ts";
import type { Advisory, Topic } from "../../../../assistant/service/memory/advisory.ts";
import type { ViewerSnapshot } from "../../../../assistant/service/protocol.ts";
import { Icon, Sun } from "../topic.js";

export type Send = (message: Message, address?: Address) => Promise<void>;

type DiscussionItem = Pick<Advisory, "id" | "revision" | "subject" | "account"> & { continuing?: boolean };
function draftKey(item: DiscussionItem) {
  return JSON.stringify([item.id, item.revision, item.account]);
}

type Chat = NonNullable<ViewerSnapshot["sampleChat"]>;
type Outgoing = {
  key: string; text: string; index: number; startRevision: Chat["revision"]; recovery?: "restore" | "retry";
};

// Each append adds one turn and one revision. Clearing or retiring history advances the starting revision.
function startRevision(chat: Chat) {
  return chat.revision === undefined ? undefined : chat.revision - chat.turns.length;
}

export function useChatTurn(chat: Chat | undefined) {
  const [sent, set] = useState<Outgoing | null>(null);
  // Another window can add a different message before this request finishes.
  const current = sent && chat && startRevision(chat) === sent.startRevision &&
    !chat.turns.slice(sent.index).some(turn => turn.text === sent.text) ? sent : null;
  useLayoutEffect(() => {
    if (sent && !current) set(null);
  }, [sent, current]);
  if (!chat) return;
  return {
    pending: current?.recovery ? undefined : current?.text,
    failed: current?.recovery ? current : null,
    dismiss: () => set(null),
    start(key: string, text: string) {
      const turn = { key, text, index: chat.turns.length, startRevision: startRevision(chat) };
      set(turn);
      return (recovery: "restore" | "retry") =>
        set(active => active === turn ? { ...turn, recovery } : active);
    },
  };
}

function Stamp({ at }: { at?: number | undefined }) {
  if (at === undefined) return null;
  const date = new Date(at);
  const label = date.toLocaleString(undefined, { dateStyle: "full", timeStyle: "medium" });
  return <time dateTime={date.toISOString()} title={label} aria-label={label}>
    {date.toLocaleTimeString(undefined, { timeStyle: "short" })}
  </time>;
}

function Day({ at, previous }: { at: number | undefined; previous: number | undefined }) {
  if (at === undefined || previous !== undefined && new Date(at).toDateString() === new Date(previous).toDateString()) return null;
  return <div class="chat-day">{new Date(at).toLocaleDateString(undefined, { dateStyle: "long" })}</div>;
}

function Exchange({ text, answer, queued, sentAt, answeredAt, previous, actions, formatted, visual, memories }: {
  queued?: boolean; memories?: string[] | undefined;
  visual?: ActivitySurface;
  formatted?: boolean;
  actions?: ComponentChildren;
  text: string; answer?: string; sentAt?: number; answeredAt?: number; previous?: number | undefined;
}) {
  return <div class="exchange">
    <Day at={sentAt} previous={previous} />
    <div role="group" aria-label="You"><p class="question">{text}</p>
      {actions ? <div class="turn-actions"><Stamp at={sentAt} />{actions}</div> : <Stamp at={sentAt} />}
    </div>
    <Day at={answeredAt} previous={sentAt} />
    <div class="answer" role="group" aria-label="Sam"><Sun />
      {answer === undefined ? <p class={queued ? "queued" : "thinking"} role="status">{queued ? "Queued" : "Thinking…"}</p> : formatted
        ? <Reply source={answer} visual={visual}><Stamp at={answeredAt} /></Reply>
        : <div><p>{answer}</p><Stamp at={answeredAt} /></div>}
    </div>
    {!!memories?.length && <details class="reply-memory">
      <summary>{memories.length === 1 ? "1 memory consulted" : memories.length + " memories consulted"}</summary>
      <ul>{memories.map(text => <li key={text}>{text}</li>)}</ul>
    </details>}
  </div>;
}

function Exchanges({ turns, pending, progress, controls, formatted = false, records }: Pick<Chat, "turns" | "progress"> & {
  formatted?: boolean; controls?: ReturnType<typeof useMessageEdit>["controls"]; pending?: string | undefined;
  records?: PersonalRecord[] | undefined;
}) {
  const available = new Map(records?.map(row => [row.ref, row.text]));
  return <>
    {turns.map((turn, index) => <Exchange key={turn.id ?? index} {...turn} formatted={formatted}
      memories={turn.memoryRefs?.flatMap(ref => available.get(ref) ?? [])}
      actions={controls?.(turn)} previous={turns[index - 1]?.answeredAt} />)}
    {pending && <Exchange key={turns.length} text={pending} queued={progress?.status === "queued"}
      {...(progress && progress.status !== "completed" && { sentAt: progress.sentAt })} previous={turns.at(-1)?.answeredAt} />}
  </>;
}

function Earlier({ turns, formatted, records }: Pick<Chat, "turns"> & { formatted: boolean; records?: PersonalRecord[] | undefined }) {
  const [expanded, toggle] = useState(false);
  return <>
    <button class="check-link" type="button" aria-expanded={expanded} onClick={() => toggle(!expanded)}>Earlier messages</button>
    {expanded && <section aria-label="Before the last memory change">
      <small>Saved before the last change. Sam won’t use these replies in new answers.</small>
      <Exchanges formatted={formatted} turns={turns} records={records} />
    </section>}
  </>;
}

export function Transcript({ turns, records, earlier, visible, pending, progress, position, personal, revision, formatted = false }: Chat & {
  records?: PersonalRecord[] | undefined;
  formatted?: boolean;
  personal?: ReturnType<typeof usePrivateChat> | undefined; visible: boolean; pending: string | undefined }) {
  const { controls, dialog } = useMessageEdit(personal, revision);
  const rewind = personal?.pendingEdit ? turns.findIndex(turn => turn.id === personal.pendingEdit) : -1;
  const visibleTurns = rewind < 0 ? turns : turns.slice(0, rewind);
  const log = useRef<HTMLDivElement>(null);
  const seen = useRef(0);
  useLayoutEffect(() => {
    if (!visible) return;
    const flow = log.current?.closest(".flow");
    if (position !== undefined && flow) {
      flow.scrollTop = pending || position < 0 ? flow.scrollHeight : position;
    } else if (pending || turns.length > seen.current) {
      const answer = log.current?.lastElementChild?.querySelector(".answer");
      answer?.scrollIntoView({ block: pending ? "end" : "start" });
    }
    seen.current = turns.length;
  }, [turns.length, pending, visible]);
  return <>
    {!!earlier?.length && <Earlier formatted={formatted} records={records} key={earlier.length} turns={earlier} />}
    <div ref={log} role="log" aria-label="Conversation with Sam">
      <Exchanges formatted={formatted} turns={visibleTurns} records={records} pending={pending} {...(progress && { progress })} controls={controls} />
    </div>
    {dialog}
  </>;
}

export function Composer({ visible, topic, clear, items, send, sample, personal, describedBy }: {
  describedBy?: string | undefined;
  personal?: ReturnType<typeof usePrivateChat> | undefined;
  sample?: ReturnType<typeof useChatTurn>;
  visible: boolean; topic: Topic | null; clear: () => void; items: DiscussionItem[]; send: Send;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [drafts, update] = useState(new Map<string, string>());
  const [busy, wait] = useState(false);
  const [notice, explain] = useState("");
  const edited = useRef(0);
  const linked = topic && items.find(row => row.id === topic.id && row.revision === topic.revision);
  const key = linked ? draftKey(linked) : "";
  const failed = sample?.failed?.key === key ? sample.failed : null;
  const text = personal?.text ?? drafts.get(key) ?? (failed?.recovery === "restore" ? failed.text : "");
  const active = useRef(key);
  active.current = key;
  function type(value: string) {
    update(current => {
      const next = new Map(current);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    });
  }
  useLayoutEffect(() => {
    const live = new Set(["", ...items.map(draftKey)]);
    if ([...drafts.keys()].some(id => !live.has(id))) {
      update(new Map([...drafts].filter(([id]) => live.has(id))));
    }
  }, [items, drafts]);
  useLayoutEffect(() => {
    if (topic && visible) field.current?.focus();
  }, [topic, visible]);
  useLayoutEffect(() => {
    if (personal || !topic || linked) return;
    clear();
    if (!busy) explain("This item changed. Open the latest version in Inbox.");
  }, [topic, linked, busy]);
  async function submit(resend?: string) {
    const question = resend ?? text;
    if (!question.trim() || busy || sample?.pending || (topic && !linked)) return;
    if (personal) {
      field.current?.focus();
      return personal.submit(question);
    }
    const version = edited.current;
    const recover = sample?.start(key, question);
    if (sample) {
      field.current?.focus();
      if (!resend) type("");
    }
    wait(true);
    explain("");
    try {
      await send({ text: question, ...(topic && { topic }) });
      if (!sample) type("");
      if (active.current === key && !sample && !linked?.continuing) clear();
    } catch {
      if (recover) recover(version === edited.current && !resend ? "restore" : "retry");
      else if (active.current === key) explain("I couldn’t use that message. Check the latest details in Inbox.");
    } finally { wait(false); }
  }
  return <div class="composer" hidden={!visible}>
    {personal?.error && <div role="alert">
      <small>{personal.error}</small>
      {personal.conflict !== undefined && <p>{personal.conflict || "The saved draft is empty."}</p>}
      <button type="button" class="check-link" onClick={personal.retry}>
        {personal.conflict !== undefined ? "Replace saved draft" : "Retry save"}
      </button>
      {personal.conflict !== undefined && <button type="button" class="check-link" onClick={personal.useSaved}>
        Discard my edits and use saved draft
      </button>}
    </div>}
    {personal?.failedEdit && <div role="alert" class="edit-retry">
      <small>Sam couldn’t reply to your edit. Your original messages are still here.</small>
      <p>{personal.failedEdit.text}</p>
      <button type="button" class="check-link" onClick={() => void personal.failedEdit?.retry()}>Retry edit</button>
    </div>}
    {personal?.failed && <small role="alert">Sam couldn’t reply. Try again.</small>}
    {personal?.failed && personal.text !== personal.failed && <button class="check-link retry" type="button"
      onClick={() => void submit(personal.failed)}><span>Retry “{personal.failed}”</span></button>}
    {(failed || notice) && <small role="alert">{failed ? "Sam couldn’t reply. Try again." : notice}</small>}
    {failed?.recovery === "retry" && <button class="check-link retry" type="button" onClick={() => void submit(failed.text)}>
      <span>Retry “{failed.text}”</span>
    </button>}
    <form autoComplete="off" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {personal && topic && !linked && <small role="alert">This item changed or is no longer available.</small>}
      {linked && !personal && <div class="context"><Icon name="reply" /><b>{linked.subject} · {linked.account}</b>
        <button type="button" aria-label="Clear topic" disabled={busy}
          onClick={() => { clear(); field.current?.focus(); }}><Icon name="x" /></button>
      </div>}
      <div class="message-input">
        <input ref={field} aria-describedby={describedBy} aria-label="Message Sam" placeholder="Message Sam…" spellcheck={false} autoComplete="off"
          value={text} readOnly={(!sample && busy) || !!(personal && topic && !linked)} maxLength={1024} onInput={event => {
            if (failed?.recovery === "restore") sample?.dismiss();
            edited.current++;
            if (personal) personal.edit(event.currentTarget.value);
            else type(event.currentTarget.value);
            explain("");
          }} />
        <button class="send" disabled={busy || !!personal?.pending || !!(personal && topic && !linked) || !!sample?.pending || !text.trim()} aria-label="Send message"><Icon name="arrow-up" /></button>
      </div>
    </form>
    {busy && !sample && <small role="status">Checking…</small>}
  </div>;
}

export function ChatRemoval({ revision, control, compact }: { revision: number; control: ClearChat; compact?: boolean }) {
  const [review, select] = useState("");
  const [busy, wait] = useState(false);
  const [error, report] = useState("");

  async function request(op: "preview" | "cancel" | "confirm") {
    if (busy || (op !== "preview" && !review)) return;
    wait(true);
    report("");
    try {
      if (op === "preview") {
        const preview = await control({ op, revision });
        if (!preview?.review) throw Error("Missing review");
        select(preview.review);
      } else {
        select("");
        await control({ op, review });
      }
    } catch {
      report("Couldn’t complete the request. Try again.");
    } finally {
      wait(false);
    }
  }

  return <div class="source-manager records">
    <button type="button" aria-disabled={busy} aria-label="Clear chat" title="Clear chat" onClick={() => void request("preview")}>
      {compact ? <Icon name="trash" /> : "Clear chat"}
    </button>
    {busy && <span role="status">Updating…</span>}
    {error && <span role="alert">{error}</span>}
    <EditDialog open={!!review} readOnly title="Clear chat?" busy={busy} onClose={() => void request("cancel")}>
      {review && <>
        <p id="chat-removal">This permanently deletes the saved conversation from this device.</p>
        <div class="source-actions">
          <button type="button" data-autofocus onClick={() => void request("cancel")}>Cancel</button>
          <button type="button" class="apply danger" aria-describedby="chat-removal"
            onClick={() => void request("confirm")}>Delete conversation</button>
        </div>
      </>}
    </EditDialog>
  </div>;
}
