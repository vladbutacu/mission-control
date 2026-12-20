import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../topic.js";
import type { Chat } from "./private-chat.js";
import { dashboardOrigin } from "../../../../assistant/service/viewer-origin.js";
import "./recent-chats.css";

type Rows = NonNullable<Chat["conversations"]>;

export function ChatStatus({ row }: { row: Rows[number] }) {
  const { status, hasDraft, title } = row;
  if (status === "queued" || status === "thinking" || status === "failed") {
    return <span class="chat-status" data-status={status}>
      {{ queued: "Queued", thinking: "Thinking", failed: "Failed" }[status]}
    </span>;
  }
  return <>
    {hasDraft && title !== "Draft" && <span class="draft">Draft</span>}
    {status === "completed" && <span class="chat-status" role="img" aria-label="Reply ready" title="Reply ready">
      <Icon name="check" />
    </span>}
  </>;
}

export function RecentChats({ rows, selected, open }: {
  rows: Rows; selected: string; open: (id: string) => void;
}) {
  const [expanded, toggle] = useState(true);
  const [all, showAll] = useState(false);
  const recent = all ? rows : rows.slice(0, 3);
  const active = rows.find(row => row.id === selected);
  if (active && !recent.includes(active)) recent[2] = active;
  return <>
    <button type="button" onClick={() => open("new")}><Icon name="edit" />New chat</button>
    {rows.length > 0 && <button class="recent-toggle" aria-expanded={expanded} type="button" onClick={() => toggle(!expanded)}>
      Recent chats<Icon name={expanded ? "chevron-down" : "chevron-right"} />
    </button>}
    {expanded && <div class="recent-list">
      {recent.map(row => <div key={row.id} class="recent-row">
        <button type="button" onClick={() => open(row.id)} aria-current={row.id === selected ? "page" : undefined} title={row.title}>
          <Icon name={row.topic ? "inbox" : "reply"} /><span class="subject">{row.title}</span>
          <ChatStatus row={row} />
        </button>
        <button type="button" class="remove-chat" aria-label={"Delete " + row.title} title="Delete chat"
          onClick={() => open("review-delete:" + row.id)}><Icon name="trash" /></button>
      </div>)}
    </div>}
    {expanded && rows.length > 3 && <button type="button" class="more-chats" aria-expanded={all} onClick={() => showAll(!all)}>
      {all ? "Show less" : "Show more"}<Icon name={all ? "chevron-up" : "chevron-down"} />
    </button>}
  </>;
}

export function PrivateRail({ chat, dashboard, count }: { chat: Chat; dashboard: string; count: number }) {
  const [selected, select] = useState("");
  const rail = useRef<HTMLElement>(null);
  const origin = dashboardOrigin(dashboard);
  useLayoutEffect(() => {
    const node = rail.current;
    if (!node || !origin) return;
    function receive(event: MessageEvent) {
      if (event.source !== window.parent || event.origin !== origin || event.data?.type !== "sam-active") return;
      select(event.data.selected);
      document.documentElement.dataset["theme"] = event.data.light ? "light" : "dark";
    }
    const size = () => window.parent.postMessage({ type: "sam-size", height: node!.offsetHeight, count }, origin);
    const observer = new ResizeObserver(size);
    observer.observe(node);
    window.addEventListener("message", receive);
    size();
    return () => {
      observer.disconnect();
      window.parent.postMessage({ type: "sam-size", height: 0, count: 0 }, origin);
      window.removeEventListener("message", receive);
    };
  }, [origin, count]);
  if (!origin) return null;
  return <nav class="sam-recent" ref={rail} aria-label="Assistant chats">
    <RecentChats rows={chat.conversations ?? []} selected={selected}
      open={action => window.parent.postMessage({ type: "sam-open", action }, origin)} />
  </nav>;
}
