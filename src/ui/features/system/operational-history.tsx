import { api } from "@ui/data/api.js";
import { ui } from "@ui/app/state.js";
import { errorToast } from "@ui/overlays/toast.js";
import { useEffect, useRef, useState } from "preact/hooks";
import type { OperationalHistoryEvent, OperationalHistoryPage } from "../../../core/tasks/history.ts";

interface HistoryEntry extends OperationalHistoryEvent {
  taskExists?: boolean;
}

interface HistorySnapshot extends OperationalHistoryPage {
  entries: HistoryEntry[];
}

interface HistoryFilters {
  q: string;
  projectId: string;
  taskId: string;
  actor: string;
  action: string;
  from: string;
  to: string;
}

const EMPTY_FILTERS: HistoryFilters = { q: "", projectId: "", taskId: "", actor: "", action: "", from: "", to: "" };

function historyQuery(filters: HistoryFilters, cursor?: string | null, pageSize?: number): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (!value.trim()) continue;
    const dateBound = key === "from" ? `${value}T00:00:00` : key === "to" ? `${value}T23:59:59.999` : null;
    query.set(key, dateBound ? new Date(dateBound).toISOString() : value.trim());
  }
  if (cursor) query.set("cursor", cursor);
  if (pageSize) query.set("pageSize", String(pageSize));
  return query.toString();
}

function formattedTime(value: string): string {
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? value : timestamp.toLocaleString();
}

function sourceLabel(entry: HistoryEntry): string {
  if (entry.taskId) return entry.taskTitle || "Unknown task";
  return entry.targetTitle || entry.targetId || "Installation";
}

async function openTask(taskId: string): Promise<void> {
  const { navigate } = await import("@ui/app/router.js");
  navigate("task", taskId);
}

async function openConnectors(): Promise<void> {
  const { navigate } = await import("@ui/app/router.js");
  navigate("settings", null, { settingsSection: "connectors" });
}

function HistorySource({ entry, taskExists, connectorExists }: { entry: HistoryEntry; taskExists: boolean; connectorExists: boolean }) {
  const label = sourceLabel(entry);
  const runInventoryAvailable = Array.isArray(ui.data?.runs);
  const runExists = entry.runId ? ui.data?.runs?.some((run) => run.id === entry.runId) ?? false : false;
  return (
    <div class="operational-history-sources">
      {taskExists ? (
        <button class="home-review-task-link" type="button" onClick={() => void openTask(entry.taskId)}>
          {label}
        </button>
      ) : entry.taskId ? (
        <span class="home-review-deleted-task">{label} · task deleted</span>
      ) : entry.targetId && entry.action.startsWith("connector_") && connectorExists ? (
        <button class="home-review-task-link" type="button" onClick={() => void openConnectors()}>
          {label} · connector settings
        </button>
      ) : entry.targetId && entry.action.startsWith("connector_") ? (
        <span class="home-review-deleted-task">{label} · connector removed</span>
      ) : (
        <span class="muted">{label}</span>
      )}
      {entry.runId && runInventoryAvailable && !runExists ? (
        <span class="home-review-deleted-task">Run {entry.runId.slice(0, 8)} · run deleted</span>
      ) : entry.runId ? (
        <a class="home-review-task-link operational-history-run"
          href={`/api/runs/${encodeURIComponent(entry.runId)}/tail?since=0`} target="_blank" rel="noreferrer">
          Run {entry.runId.slice(0, 8)}
        </a>
      ) : null}
    </div>
  );
}

export function OperationalHistory({ initialSnapshot }: { initialSnapshot?: HistorySnapshot } = {}) {
  const [snapshot, setSnapshot] = useState<HistorySnapshot | null>(initialSnapshot ?? null);
  const [olderEntries, setOlderEntries] = useState<HistoryEntry[]>([]);
  const [cursor, setCursor] = useState(snapshot?.nextCursor ?? null);
  const [loading, setLoading] = useState(!initialSnapshot);
  const [hasPaged, setHasPaged] = useState(false);
  const [filters, setFilters] = useState<HistoryFilters>(EMPTY_FILTERS);
  const [draft, setDraft] = useState<HistoryFilters>(EMPTY_FILTERS);
  const requestId = useRef(0);
  const activeFilters = useRef(filters);
  const activeOlderEntries = useRef(olderEntries);
  const activeHasPaged = useRef(hasPaged);
  activeFilters.current = filters;
  activeOlderEntries.current = olderEntries;
  activeHasPaged.current = hasPaged;
  const entries = [...(snapshot?.entries ?? []), ...olderEntries];

  const loadFirstPage = async (nextFilters: HistoryFilters, preservePages: boolean) => {
    const request = ++requestId.current;
    setLoading(true);
    try {
      const page = await api<HistorySnapshot>(`/api/history?${historyQuery(nextFilters)}`);
      if (request !== requestId.current || !page) return;
      setSnapshot(page);
      if (!preservePages) {
        setOlderEntries([]);
        setCursor(page.nextCursor);
        setHasPaged(false);
      } else if (!activeHasPaged.current) {
        setCursor(page.nextCursor);
      }
    } catch (error) {
      if (request === requestId.current) errorToast(error instanceof Error ? error.message : "Could not load operational history.");
    } finally {
      if (request === requestId.current) setLoading(false);
    }
  };

  const applyFilters = (event: Event) => {
    event.preventDefault();
    const next = { ...draft };
    setFilters(next);
    void loadFirstPage(next, false);
  };

  const resetFilters = () => {
    setDraft(EMPTY_FILTERS);
    setFilters(EMPTY_FILTERS);
    void loadFirstPage(EMPTY_FILTERS, false);
  };

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!active) return;
      await loadFirstPage(activeFilters.current, activeHasPaged.current);
    };
    document.addEventListener("harness:state-applied", load);
    void load();
    return () => {
      active = false;
      requestId.current++;
      document.removeEventListener("harness:state-applied", load);
    };
  }, []);

  const loadOlder = async () => {
    if (!cursor || loading) return;
    const request = ++requestId.current;
    setLoading(true);
    try {
      const query = historyQuery(filters, cursor, snapshot?.pageSize ?? 50);
      const page = await api<HistorySnapshot>(`/api/history?${query}`);
      if (request !== requestId.current || !page) return;
      setOlderEntries((current) => {
        const knownIds = new Set([...entries, ...current].map((entry) => entry.id));
        return [...current, ...page.entries.filter((entry) => !knownIds.has(entry.id))];
      });
      setCursor(page.nextCursor);
      setHasPaged(true);
    } catch (error) {
      if (request === requestId.current) errorToast(error instanceof Error ? error.message : "Could not load older history.");
    } finally {
      if (request === requestId.current) setLoading(false);
    }
  };

  const updateDraft = (key: keyof HistoryFilters, value: string) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  return (
    <section class="project-panel" aria-labelledby="operational-history-title">
      <header class="project-section-head">
        <div>
          <h2 id="operational-history-title">Operational history</h2>
          <span class="muted">Approvals, retries, steering, connector changes, and recovery decisions across this installation.</span>
        </div>
      </header>
      <form class="operational-history-filters" onSubmit={applyFilters} role="search" aria-label="Search operational history">
        <label>Search <input type="search" value={draft.q} onInput={(event) => updateDraft("q", (event.currentTarget as HTMLInputElement).value)} /></label>
        <label>Project ID <input type="search" value={draft.projectId} onInput={(event) => updateDraft("projectId", (event.currentTarget as HTMLInputElement).value)} /></label>
        <label>Task ID <input type="search" value={draft.taskId} onInput={(event) => updateDraft("taskId", (event.currentTarget as HTMLInputElement).value)} /></label>
        <label>Actor <input type="search" value={draft.actor} onInput={(event) => updateDraft("actor", (event.currentTarget as HTMLInputElement).value)} /></label>
        <label>Action <input type="search" value={draft.action} onInput={(event) => updateDraft("action", (event.currentTarget as HTMLInputElement).value)} /></label>
        <label>From <input type="date" value={draft.from} onInput={(event) => updateDraft("from", (event.currentTarget as HTMLInputElement).value)} /></label>
        <label>To <input type="date" value={draft.to} onInput={(event) => updateDraft("to", (event.currentTarget as HTMLInputElement).value)} /></label>
        <button type="submit">Apply filters</button>
        <button type="button" onClick={resetFilters}>Reset</button>
      </form>
      {entries.length ? (
        <ol class="home-review-list operational-history-list">
          {entries.map((entry) => (
            <li class="home-review-entry is-read" key={entry.id}>
              <div class="home-review-entry-content">
                <div class="home-review-entry-meta">
                  <span>{entry.action.replaceAll("_", " ")}</span>
                  <span class="merge-state merge-state-closed">{entry.outcome}</span>
                  <span>{entry.actor || "unknown"}</span>
                  <time dateTime={entry.eventTime}>{formattedTime(entry.eventTime)}</time>
                </div>
                <p class="home-review-summary">{entry.summary}</p>
                <HistorySource
                  entry={entry}
                  taskExists={Boolean(ui.data?.tasks.some((task) => task.id === entry.taskId))}
                  connectorExists={Boolean(ui.data?.connectors.connections.some((connection) => connection.id === entry.targetId))}
                />
              </div>
            </li>
          ))}
        </ol>
      ) : loading ? (
        <div class="empty-state" role="status">Loading operational history…</div>
      ) : (
        <div class="empty-state" role="status">
          {Object.values(filters).some(Boolean)
            ? cursor ? "No matches on this page. Search older history to continue." : "No history matches these filters."
            : cursor ? "No events on this page. Load older history to continue." : "No operational history yet."}
        </div>
      )}
      {cursor ? (
        <button class="home-review-load-more" type="button" disabled={loading} onClick={() => void loadOlder()}>
          {loading ? "Loading…" : !entries.length && Object.values(filters).some(Boolean) ? "Search older history" : "Load older history"}
        </button>
      ) : null}
    </section>
  );
}
