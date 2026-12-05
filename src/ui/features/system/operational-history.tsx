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
  const activeHasPaged = useRef(hasPaged);
  activeFilters.current = filters;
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
      if (request === requestId.current) errorToast(error instanceof Error ? error.message : "Could not load activity history.");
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

  const filtered = Object.values(filters).some(Boolean);
  const extraFilters = Object.entries(filters).filter(([key, value]) => key !== "q" && value).length;

  return (
    <section class="project-panel" aria-labelledby="operational-history-title">
      <header class="project-section-head">
        <h2 id="operational-history-title">Activity history</h2>
      </header>
      <form class="operational-history-filters" onSubmit={applyFilters} role="search" aria-label="Search activity history">
        <div class="history-search">
          <input class="input" type="search" aria-label="Search history" placeholder="Search history" value={draft.q}
            onInput={(event) => updateDraft("q", (event.currentTarget as HTMLInputElement).value)} />
          <button class="btn btn-sm" type="submit">Apply filters</button>
          {filtered ? <button class="btn btn-sm btn-ghost" type="button" onClick={resetFilters}>Clear filters</button> : null}
        </div>
        <details class="system-disclosure history-details">
          <summary>More filters{extraFilters ? ` (${extraFilters} applied)` : ""}</summary>
          <div class="history-filter-fields">
            {([
              ["projectId", "Project ID", "search"],
              ["taskId", "Task ID", "search"],
              ["actor", "Performed by", "search"],
              ["action", "Action", "search"],
              ["from", "From", "date"],
              ["to", "To", "date"]
            ] as const).map(([key, label, type]) => (
              <label class="field" key={key}>
                <span class="field-label">{label}</span>
                <input class="input" {...(type === "date" ? { type: "date" } : { type: "search" })} value={draft[key]}
                  onInput={(event) => updateDraft(key, (event.currentTarget as HTMLInputElement).value)} />
              </label>
            ))}
          </div>
        </details>
      </form>
      {entries.length ? (
        <ol class="home-review-list operational-history-list">
          {entries.map((entry) => (
            <li class="history-entry" key={entry.id}>
              <div class="home-review-entry-content">
                <p class="home-review-summary">{entry.summary}</p>
                <div class="home-review-entry-meta">
                  <span>{entry.action.replaceAll("_", " ")}</span>
                  {entry.outcome !== "success" ? <span class="chip">{entry.outcome}</span> : null}
                  <span>{entry.actor || "unknown"}</span>
                  <time dateTime={entry.eventTime}>{formattedTime(entry.eventTime)}</time>
                </div>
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
        <div class="empty-state" role="status">Loading activity…</div>
      ) : (
        <div class="empty-state" role="status">
          {filtered
            ? cursor ? "No matches on this page. Search older history to continue." : "No history matches these filters."
            : cursor ? "No events on this page. Load older history to continue." : "No activity yet."}
        </div>
      )}
      {cursor ? (
        <button class="home-review-load-more" type="button" disabled={loading} onClick={() => void loadOlder()}>
          {loading ? "Loading…" : !entries.length && filtered ? "Search older history" : "Load older history"}
        </button>
      ) : null}
    </section>
  );
}
