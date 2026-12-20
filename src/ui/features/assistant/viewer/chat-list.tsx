import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { EditDialog } from "../../../shared/components/edit-dialog.js";
import { EditRow } from "../../../shared/components/edit-row.js";
import { Icon } from "../topic.js";
import { ChatStatus } from "./recent-chats.js";

import type { Action, Chat } from "./private-chat.js";
import type { ClearChat } from "./session.js";

type Row = NonNullable<Chat["conversations"]>[number];

export function DeleteChat({ row, run, close }: { row: Row; run: (action: Action) => Promise<void>; close: () => void }) {
  const [busy, wait] = useState(false);
  const [error, report] = useState("");
  return <div class="chat-list source-manager" data-deleting="true">
    <EditDialog open title="Delete chat?" primaryLabel="Delete chat" busy={busy} error={error} onClose={close}
      onSubmit={async () => {
        if (busy) return;
        wait(true);
        try {
          await run({ action: "delete", target: row.id, targetRevision: row.revision, targetDraftRevision: row.draftRevision });
          close();
        } catch { report("Couldn’t delete this chat. Check the latest changes and try again."); }
        finally { wait(false); }
      }}>
      <p>Permanently delete “{row.title}” and its draft?</p>
    </EditDialog>
  </div>;
}

export function ChatList({ remove, chat, saved, standalone, active, run, clearChat, history, navigate, flush }: {
  remove: (row: Row) => void; history: boolean; navigate: (id: string) => void; flush: () => Promise<void>;
  chat: Chat; saved: boolean; standalone: boolean; active: boolean; run: (action: Action) => Promise<void>; clearChat: ClearChat;
}) {
  const [review, confirm] = useState("");
  const [query, search] = useState("");
  const [menu, expand] = useState("");
  const [edit, select] = useState<Row | null>(null);
  const [title, type] = useState("");
  const [busy, wait] = useState(false);
  const [error, report] = useState("");
  function close() {
    if (review) void clearChat({ op: "cancel", review }).catch(() => {});
    confirm("");
    expand("");
    select(null);
    report("");
  }
  async function apply(action: Action) {
    if (busy) return;
    wait(true);
    try {
      await run(action);
      close();
    } catch { report("Couldn’t update chats. Check the latest changes and try again."); }
    finally { wait(false); }
  }
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { field.current?.select(); }, [edit]);
  const rows = chat.conversations ?? [];
  const matches = rows.filter(row => [row.title, row.preview].some(value =>
    value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())));
  const current = rows.find(row => row.id === chat.id);
  function options(row: Row) {
    return <>
      <button type="button" aria-label={`Options for ${row.title}`} aria-expanded={menu === row.id}
        onClick={() => expand(menu === row.id ? "" : row.id)}>•••</button>
      {menu === row.id && <div class="chat-actions">
        <EditRow label="Rename" onOpen={() => { type(row.title); select(row); }} />
        <button type="button" class="danger" onClick={() => { expand(""); remove(row); }}>Delete</button>
      </div>}
    </>;
  }
  return <div class={history ? "flow history source-manager" : "chat-list source-manager"}>
    {history ? <div class="content source-manager chat-list">
      <h1>All chats</h1>
      <input type="search" autoComplete="off" aria-label="Search chats" placeholder="Search chats" value={query}
        onInput={event => { search(event.currentTarget.value); expand(""); }} />
      {!matches.length && <p>{rows.length ? "No matching chats" : "No saved chats"}</p>}
      {matches.map(row => <div class="chat-choice" key={row.id}>
        <button type="button" disabled={busy} onClick={() => navigate(row.id)}>
          <span class="chat-heading"><b>{row.title}</b><ChatStatus row={row} /></span>
          {row.preview && <small>{row.preview}</small>}
          <small>{[row.topic && "Inbox", row.updatedAt !== undefined &&
            new Date(row.updatedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })]
            .filter(Boolean).join(" · ")}</small>
        </button>
        {options(row)}
      </div>)}
      {!!rows.length && <details><summary>Manage history</summary>
          <button type="button" class="danger" disabled={busy} onClick={async () => {
            wait(true);
            try {
              await flush();
              const result = await clearChat({ op: "preview", revision: chat.revision! });
              if (result) confirm(result.review);
            } catch { report("Couldn’t clear chats. Try again."); }
            finally { wait(false); }
          }}>Clear all chats</button>
      </details>}
    </div> : <>
      {(saved || standalone) && <b>{current?.title ?? chat.title}</b>}
      {current && options(current)}
      {standalone && (active || saved) && <button type="button" disabled={busy} onClick={() => navigate("new")}>
        <Icon name="plus" />New chat
      </button>}
    </>}
    {!edit && !review && error && <small role="alert">{error}</small>}
    <EditDialog open={!!edit || !!review} title={review ? "Clear all chats?" : "Rename chat"}
      readOnly={!edit} busy={busy} error={error} onClose={close} primaryLabel="Save"
      onSubmit={() => {
        if (!edit) return;
        return apply({ target: edit.id, targetRevision: edit.revision, action: "rename", title });
      }}>
      {review ? <>
        <p>This permanently deletes all chats and drafts in the current assistant profile.</p>
        <button type="button" class="danger" disabled={busy} onClick={async () => {
          wait(true);
          try { await clearChat({ op: "confirm", review }); confirm(""); }
          catch { confirm(""); report("Couldn’t clear chats. Try again."); }
          finally { wait(false); }
        }}>Delete all chats</button>
      </> : edit ?
        <label>Chat title<input ref={field} required maxLength={120} value={title} onInput={event => type(event.currentTarget.value)} /></label>
        : null}
    </EditDialog>
  </div>;
}
