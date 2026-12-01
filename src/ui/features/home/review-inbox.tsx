import { api } from "@ui/data/api.js";
import { errorToast } from "@ui/overlays/toast.js";
import { useEffect, useState } from "preact/hooks";
import type { ReviewInboxEntry, ReviewInboxKind, ReviewInboxSnapshot } from "../../../core/tasks/review-inbox.ts";

const kindLabels: Record<ReviewInboxKind, string> = {
  plan: "Plan review",
  forge: "Pull request review",
  artifact: "Deliverable review"
};

async function markRead(eventId: string): Promise<void> {
  try {
    await api("/api/review-inbox/read", {
      method: "POST",
      body: JSON.stringify({ eventIds: [eventId] })
    });
    document.dispatchEvent(new Event("harness:review-inbox-refresh"));
  } catch (error) {
    errorToast(error instanceof Error ? error.message : "Could not update review history.");
  }
}

function formattedTime(value: string): string {
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? value : timestamp.toLocaleString();
}

function InboxEntry({ entry }: { entry: ReviewInboxEntry }) {
  const openTask = async () => {
    await markRead(entry.id);
    const { navigate } = await import("@ui/app/router.js");
    navigate("task", entry.taskId);
  };

  return (
    <li class={`home-review-entry${entry.read ? " is-read" : " is-unread"}`} data-outcome={entry.outcome}>
      <div class="home-review-entry-content">
        <div class="home-review-entry-meta">
          <span>{kindLabels[entry.kind]}</span>
          <span class={`merge-state merge-state-${entry.outcome === "resolved" ? "closed" : "awaiting"}`}>
            {entry.outcome === "resolved" ? "Resolved" : "Needs review"}
          </span>
          <span class="muted"><time dateTime={entry.eventTime}>{formattedTime(entry.eventTime)}</time></span>
        </div>
        <p class="home-review-summary">{entry.summary}</p>
        {entry.taskExists ? (
          <button class="home-review-task-link" type="button" onClick={openTask} aria-label={`Open task: ${entry.taskTitle}`}>
            {entry.taskTitle}
          </button>
        ) : (
          <span class="home-review-deleted-task">{entry.taskTitle} · task deleted</span>
        )}
      </div>
      {entry.read ? (
        <span class="home-review-read-label">Read</span>
      ) : (
        <button class="home-review-mark-read" type="button" onClick={() => void markRead(entry.id)}>
          Mark as read
        </button>
      )}
    </li>
  );
}

export function ReviewInbox({ initialSnapshot }: { initialSnapshot?: ReviewInboxSnapshot } = {}) {
  const [inbox, setInbox] = useState<ReviewInboxSnapshot | null>(initialSnapshot ?? null);
  const [olderEntries, setOlderEntries] = useState<ReviewInboxEntry[]>([]);
  const [cursor, setCursor] = useState(inbox?.nextCursor ?? null);
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const next = await api<ReviewInboxSnapshot>("/api/review-inbox");
        if (!active || !next) return;
        setInbox(next);
        setOlderEntries([]);
        setCursor(next.nextCursor);
      } catch (error) {
        errorToast(error instanceof Error ? error.message : "Could not load review history.");
      }
    };
    document.addEventListener("harness:state-applied", load);
    document.addEventListener("harness:review-inbox-refresh", load);
    void load();
    return () => {
      active = false;
      document.removeEventListener("harness:state-applied", load);
      document.removeEventListener("harness:review-inbox-refresh", load);
    };
  }, []);

  const entries = [...(inbox?.entries ?? []), ...olderEntries];
  const loadOlder = async () => {
    if (!cursor) return;
    try {
      const query = new URLSearchParams({ cursor, pageSize: String(inbox?.pageSize ?? 50) });
      const page = await api<ReviewInboxSnapshot>(`/api/review-inbox?${query.toString()}`);
      if (!page) return;
      setOlderEntries((current) => {
        const existing = new Set([...(inbox?.entries ?? []), ...current].map((entry) => entry.id));
        return [...current, ...page.entries.filter((entry) => !existing.has(entry.id))];
      });
      setCursor(page.nextCursor);
    } catch (error) {
      errorToast(error instanceof Error ? error.message : "Could not load review history.");
    }
  };
  return (
    <section class="home-review-inbox" aria-labelledby="home-review-inbox-title">
      <header class="home-review-inbox-head">
        <div>
          <h2 id="home-review-inbox-title">Review inbox</h2>
          <p class="muted">Requests stay here after they are resolved.</p>
        </div>
        <span class="badge" aria-label={`${inbox?.unreadCount ?? 0} unread review requests`}>
          {inbox?.unreadCount ?? 0} unread
        </span>
      </header>
      {entries.length ? (
        <ol class="home-review-list">
          {entries.map((entry) => <InboxEntry key={entry.id} entry={entry} />)}
        </ol>
      ) : (
        <div class="empty-state home-review-empty">No review requests yet.</div>
      )}
      {cursor ? <button class="home-review-load-more" type="button" onClick={() => void loadOlder()}>Load older reviews</button> : null}
    </section>
  );
}
