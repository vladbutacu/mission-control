import { api } from "@ui/data/api.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import { useEffect, useState } from "preact/hooks";

import type {
  ProviderConditionEntry,
  ProviderConditionReason,
  ProviderConditionSnapshot
} from "../../../core/agents/provider-conditions.ts";
import { navigate } from "@ui/app/router.js";

const reasonLabels: Record<ProviderConditionReason, string> = {
  "credits-exhausted": "Credits exhausted",
  "rate-limited": "Rate limited",
  "authentication-failed": "Authentication",
  "missing-executable": "Tool unavailable",
  "execution-mode-unsupported": "Execution constraint",
  "usage-unknown": "Usage unknown",
  "preferred-tool-skipped": "Fallback used",
  "stage-blocked": "Stage blocked"
};

function formattedTime(value: string): string {
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? value : timestamp.toLocaleString();
}

async function markRead(id: string): Promise<void> {
  await api("/api/provider-conditions/read", {
    method: "POST",
    body: JSON.stringify({ episodeIds: [id] })
  });
  document.dispatchEvent(new Event("harness:provider-condition-refresh"));
}

async function openTask(entry: ProviderConditionEntry): Promise<void> {
  if (!entry.scope.taskId) return;
  try {
    if (!entry.read) await markRead(entry.id);
    navigate("task", entry.scope.taskId);
  } catch (error) {
    errorToast(error instanceof Error ? error.message : "Could not open the affected task.");
  }
}

async function runAction(entry: ProviderConditionEntry): Promise<void> {
  const toolId = encodeURIComponent(entry.scope.toolId);
  try {
    switch (entry.suggestedAction.kind) {
      case "refresh-usage":
        await api("/api/agent-config/usage/refresh", { method: "POST" });
        toast("Provider usage refreshed.", { tone: "success" });
        break;
      case "probe-tool":
        await api("/api/agent-config/probe", { method: "POST", body: JSON.stringify({ toolId: entry.scope.toolId }) });
        toast("Tool probe completed.", { tone: "success" });
        break;
      case "disable-tool":
        await api(`/api/agent-config/tools/${toolId}/enabled`, { method: "POST", body: JSON.stringify({ enabled: false }) });
        toast("Tool disabled for future automatic routes.", { tone: "success" });
        break;
      case "enable-tool":
        await api(`/api/agent-config/tools/${toolId}/enabled`, { method: "POST", body: JSON.stringify({ enabled: true }) });
        toast("Tool enabled for future automatic routes.", { tone: "success" });
        break;
      case "open-settings":
        if (!entry.read) await markRead(entry.id);
        navigate("settings");
        return;
      case "open-task":
      case "inspect-alternatives":
      case "retry-stage":
      case "clear-pin":
        await openTask(entry);
        return;
    }
    document.dispatchEvent(new Event("harness:refresh"));
    if (!entry.read) await markRead(entry.id);
    document.dispatchEvent(new Event("harness:provider-condition-refresh"));
  } catch (error) {
    errorToast(error instanceof Error ? error.message : "Could not complete the provider action.");
  }
}

function ConditionEntry({ entry }: { entry: ProviderConditionEntry }) {
  const targetName = entry.scope.modelPoolId ?? entry.scope.toolId;
  return (
    <li class={`home-review-entry home-provider-condition${entry.read ? " is-read" : " is-unread"}`} data-outcome={entry.state}>
      <div class="home-review-entry-content">
        <div class="home-review-entry-meta">
          <span>{reasonLabels[entry.reason]}</span>
          <span class={`merge-state merge-state-${entry.state === "resolved" ? "closed" : entry.severity === "critical" ? "blocked" : "awaiting"}`}>
            {entry.state === "resolved" ? "Resolved" : entry.severity === "info" ? "Information" : "Needs attention"}
          </span>
          <span class="muted">{targetName}</span>
          <span class="muted"><time dateTime={entry.lastSeenAt}>{formattedTime(entry.lastSeenAt)}</time></span>
        </div>
        <p class="home-review-summary">{entry.summary}</p>
        {entry.resetAt ? <p class="muted home-provider-reset">Known reset: <time dateTime={entry.resetAt}>{formattedTime(entry.resetAt)}</time></p> : null}
        {entry.affectedStages.length ? <p class="muted home-provider-reset">Affected stages: {entry.affectedStages.join(", ")}</p> : null}
        {entry.alternatives?.length ? (
          <p class="muted home-provider-reset">
            Eligible alternatives: {entry.alternatives.map((route) => route.modelPoolId ? `${route.toolId}/${route.modelPoolId}` : route.toolId).join(", ")}
          </p>
        ) : null}
        {entry.scope.taskId ? (
          <button class="home-review-task-link" type="button" onClick={() => void openTask(entry)}>
            {entry.taskTitle || "Open affected task"}
          </button>
        ) : null}
      </div>
      <div class="home-provider-actions">
        {entry.state === "open" ? (
          <button class="btn btn-sm" type="button" onClick={() => void runAction(entry)}>{entry.suggestedAction.kind === "clear-pin" ? "Review model pin" : entry.suggestedAction.label}</button>
        ) : null}
        {entry.state === "open" && entry.scope.kind !== "stage" ? (
          <button
            class="btn btn-sm"
            type="button"
            onClick={() => void runAction({ ...entry, suggestedAction: { kind: "disable-tool", label: "Disable tool" } })}
          >
            Disable tool
          </button>
        ) : null}
        {entry.read ? (
          <span class="home-review-read-label">Read</span>
        ) : (
          <button class="home-review-mark-read" type="button" onClick={() => void markRead(entry.id)}>Mark as read</button>
        )}
      </div>
    </li>
  );
}

export function ProviderConditionInbox() {
  const [snapshot, setSnapshot] = useState<ProviderConditionSnapshot | null>(null);
  const [olderEntries, setOlderEntries] = useState<ProviderConditionEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const next = await api<ProviderConditionSnapshot>("/api/provider-conditions");
        if (!active || !next) return;
        setSnapshot(next);
        setOlderEntries([]);
        setCursor(next.nextCursor);
      } catch (error) {
        errorToast(error instanceof Error ? error.message : "Could not load provider warnings.");
      }
    };
    document.addEventListener("harness:state-applied", load);
    document.addEventListener("harness:provider-condition-refresh", load);
    void load();
    return () => {
      active = false;
      document.removeEventListener("harness:state-applied", load);
      document.removeEventListener("harness:provider-condition-refresh", load);
    };
  }, []);

  const entries = [...(snapshot?.entries ?? []), ...olderEntries];
  const loadOlder = async () => {
    if (!cursor) return;
    try {
      const query = new URLSearchParams({ cursor, pageSize: String(snapshot?.pageSize ?? 50) });
      const page = await api<ProviderConditionSnapshot>(`/api/provider-conditions?${query.toString()}`);
      if (!page) return;
      setOlderEntries((current) => {
        const existing = new Set([...(snapshot?.entries ?? []), ...current].map((entry) => entry.id));
        return [...current, ...page.entries.filter((entry) => !existing.has(entry.id))];
      });
      setCursor(page.nextCursor);
    } catch (error) {
      errorToast(error instanceof Error ? error.message : "Could not load older provider warnings.");
    }
  };

  if (!snapshot?.totalCount) return null;
  return (
    <section class="home-review-inbox" aria-labelledby="home-provider-inbox-title">
      <header class="home-review-inbox-head">
        <div>
          <h2 id="home-provider-inbox-title">Provider warnings</h2>
          <p class="muted">Tool and stage conditions stay here through recovery.</p>
        </div>
        <span class="badge" aria-label={`${snapshot.unreadCount} unread provider warnings`}>
          {snapshot.unreadCount} unread
        </span>
      </header>
      <ul class="home-review-list">
        {entries.map((entry) => <ConditionEntry key={entry.id} entry={entry} />)}
      </ul>
      {cursor ? <button class="btn btn-sm" type="button" onClick={() => void loadOlder()}>Load older</button> : null}
    </section>
  );
}
