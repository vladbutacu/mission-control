import { IssueProjectAssignment } from "./issue-project-assignment.js";
import { SourceAssignments } from "./source-assignments.js";
import { IssueDetails, type Row } from "../../shared/components/issue-details.js";
import type { DiscoveryCoverage } from "../../../shared/connector-coverage.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { navigate } from "@ui/app/router.js";
import { ticketLink } from "@ui/shared/ticket-link.js";
import { continueDiscovery } from "@ui/data/discovery-continuation.js";
import { refreshBacklogCounts } from "@ui/shell/backlog-counts.js";

const sources: Record<string, string> = { github: "GitHub", gitlab: "GitLab", clickup: "ClickUp" };

interface Page {
  items: Row[];
  counts?: { ready: number; blocked: number; unverified: number };
  total: number;
  count: number;
  labels: string[];
  page: number;
  size: number;
  connections: Array<{ id: string; source: string; account?: string; scope?: string; coverage: DiscoveryCoverage | null }>;
}
interface Selection { search: string; source: string; label: string; readiness: string; page: number }
const selections = new Map<string, Selection>();
const initial: Selection = { search: "", source: "", label: "", readiness: "", page: 1 };

function BacklogItem({ row, start, starting, unassigned }: {
  row: Row; start: (row: Row) => void; starting: boolean; unassigned: boolean
}) {
  const [assigning, setAssigning] = useState(false);
  const link = ticketLink(row.source, row.url);
  const reference = `${sources[row.source]} #${row.number}`;
  const checked = new Date(row.checkedAt);
  return <li>
    <div class="backlog-summary">
      <div class="backlog-title">{row.title}</div>
      <div class="backlog-meta">
        {link ? <a href={link.url} target="_blank" rel="noopener noreferrer">{reference}</a> : <span>{reference}</span>}
        {row.labels.map(label => <span class="badge" key={label}>{label}</span>)}
        {row.priority && !row.labels.includes(row.priority) && <span>Priority {row.priority}</span>}
        <time dateTime={row.checkedAt} title={checked.toLocaleString()}>
          {row.stale ? "Stale cache" : "Synced"} {checked.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
        </time>
      </div>
      <div class="backlog-meta">
        <span>{row.projectName ?? "Unassigned"}{row.overrideProjectId ? " · Individual assignment" : " · Source default"}</span>
        {row.automationReason && <span>{row.automationReason}</span>}
      </div>
      <IssueDetails row={row} />
    </div>
    {!row.taskId && !row.ambiguousLink && <button class="btn" type="button" disabled={row.stale}
      onClick={() => setAssigning(true)}>Assign project</button>}
    {assigning && <IssueProjectAssignment row={row} close={() => setAssigning(false)}
      refresh={() => document.dispatchEvent(new Event("harness:backlog-invalidated"))} />}
    {row.ambiguousLink ? <span>Multiple linked tickets</span> : row.taskId ? <button class="btn" type="button" onClick={() => navigate("task", row.taskId!)}>Open ticket</button>
      : row.readiness && <button class="btn" type="button"
        disabled={starting || unassigned || row.stale || row.readiness !== "ready"}
        onClick={() => start(row)}>{starting ? "Starting…" : "Start planning"}</button>}
  </li>;
}

export function ProjectBacklog({ projectId }: { projectId: string }) {
  const [selection, setSelection] = useState<Selection>(() => selections.get(projectId) ?? initial);
  const [data, setData] = useState<Page | null>(null);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const [account, setAccount] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [starting, setStarting] = useState<string | null>(null);
  const [started, setStarted] = useState<Record<string, string>>({});
  const lastSearch = useRef(selection.search);
  const mounted = useRef(true);
  const connections = (data?.connections ?? []).filter(c => !selection.source || c.source === selection.source);
  const partial = connections.filter(c => c.coverage && !c.coverage.complete);
  const selected = connections.length < 2 || account === "~all" ? connections : connections.filter(c => (c.scope ?? c.id) === account);
  const incomplete = selected.filter(c => c.coverage && !c.coverage.complete);
  const syncLabel = !incomplete.length ? "Sync here"
    : incomplete.some(c => c.coverage?.reason !== "limit") ? "Retry sync" : "Continue sync";
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function change(next: Selection) {
    if (selection.source !== next.source) setAccount("");
    selections.set(projectId, next);
    setSelection(next);
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    const query = new URLSearchParams({ ...selection, page: String(selection.page) });
    const load = () => {
      lastSearch.current = selection.search;
      void api<Page>(`/api/projects/${encodeURIComponent(projectId)}/backlog?${query}`, { signal: controller.signal })
        .then(result => {
          if (controller.signal.aborted) return;
          if (!result) throw new Error("Backlog unavailable.");
          setData(result);
          if (result.page !== selection.page) change({ ...selection, page: result.page });
        })
        .catch((cause: Error) => {
          if (!controller.signal.aborted) { setData(null); setLoadError(cause.message); }
        });
    };
    const timer = selection.search === lastSearch.current ? undefined : setTimeout(load, 250);
    if (!timer) load();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [projectId, selection, revision]);

  useEffect(() => {
    const refresh = () => {
      setData(null);
      setRevision(value => value + 1);
    };
    document.addEventListener("harness:backlog-invalidated", refresh);
    return () => document.removeEventListener("harness:backlog-invalidated", refresh);
  }, []);

  async function start(row: Row) {
    if (starting || !row.startKey) return;
    setStarting(row.key);
    setError("");
    try {
      const task = await api<{ id: string }>(`/api/connectors/${encodeURIComponent(row.connectionId)}/issues/start`, {
        method: "POST", body: JSON.stringify({ key: row.startKey, scope: connections.find(c => c.id === row.connectionId)?.scope, expectedProjectId: projectId })
      });
      if (!task?.id) throw new Error("Start result unavailable. Refresh to check the linked ticket.");
      setStarted(previous => ({ ...previous, [row.key]: task.id }));
      void refreshBacklogCounts();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start planning. Refresh to check the ticket.");
      setRevision(value => value + 1);
    } finally { setStarting(null); }
  }

  async function sync() {
    if (!data || syncing) return;
    setSyncing(true);
    setError("");
    const failures: string[] = [];
    try {
      for (const connection of incomplete.length ? incomplete : selected) {
        if (!mounted.current) break;
        try {
          const result = await continueDiscovery(async continuation => {
            const query = new URLSearchParams({ coverage: "1", refreshDependencies: "1", ...(connection.scope && { scope: connection.scope }),
              ...(connection.source !== "clickup" && { incremental: "1" }), ...(continuation && { continuation }) });
            const response = await api<{ coverage: DiscoveryCoverage | null }>(
              `/api/connectors/${encodeURIComponent(connection.id)}/import?${query}`, { method: "POST" });
            if (typeof response?.coverage?.complete !== "boolean") throw new Error("Could not verify issue coverage.");
            return response;
          }, () => {}, () => mounted.current, connection.coverage?.continuation);
          if (result?.coverage && !result.coverage.complete) throw new Error("Sync is incomplete.");
        } catch (cause) {
          failures.push(`${connection.source}: ${cause instanceof Error ? cause.message : "Sync failed."}`);
        }
      }
      if (mounted.current && failures.length) setError(failures.join(" "));
    } finally {
      if (mounted.current) {
        setSyncing(false);
        setRevision(value => value + 1);
      }
      void refreshBacklogCounts();
    }
  }

  return <section class="project-backlog">
    <div class="project-section-head">
      <h2>{projectId === "~unassigned" ? "Imported issues" : "Backlog"}</h2>
      <span class="muted" role="status">{data && !partial.length && (data.total === data.count
        ? `${data.count} ${data.count === 1 ? "import" : "imports"}` : `${data.total} of ${data.count} imports`)}</span>
      <button class="btn" type="button" disabled={syncing || !selected.length} onClick={() => void sync()}>
        {syncing ? "Syncing…" : syncLabel}
      </button>
    </div>
    {projectId === "~unassigned" && <SourceAssignments />}
    <div class="backlog-filters">
      {connections.length > 1 && <select class="select" aria-label="Sync account" disabled={syncing} value={account}
        onChange={e => setAccount(e.currentTarget.value)}>
        <option value="">Choose account to sync</option>
        {connections.map(c => <option key={c.id} value={c.scope ?? c.id}>{sources[c.source]} · {c.account ?? c.id}</option>)}
        <option value="~all">All listed accounts</option>
      </select>}
      <input class="input" type="search" aria-label="Search backlog" placeholder="Search backlog"
        value={selection.search} onInput={e => change({ ...selection, search: e.currentTarget.value, page: 1 })} />
      <select class="select" aria-label="Filter by source" value={selection.source}
        onChange={e => change({ ...selection, source: e.currentTarget.value, page: 1 })}>
        <option value="">All sources</option>
        {Object.entries(sources).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
      </select>
      <select class="select" aria-label="Filter by readiness" value={selection.readiness ?? ""}
        onChange={e => change({ ...selection, readiness: e.currentTarget.value, page: 1 })}>
        <option value="">All readiness</option>
        <option value="ready">Ready{data?.counts ? ` (${data.counts.ready})` : ""}</option>
        <option value="blocked">Blocked{data?.counts ? ` (${data.counts.blocked})` : ""}</option>
        <option value="unverified">Unverified{data?.counts ? ` (${data.counts.unverified})` : ""}</option>
      </select>
      <select class="select" aria-label="Filter by label" value={selection.label}
        onChange={e => change({ ...selection, label: e.currentTarget.value, page: 1 })}>
        <option value="">All labels</option>
        {data?.labels.map(label => <option value={label} key={label}>{label}</option>)}
      </select>
    </div>
    {partial.length > 0 && <p role="status" class="muted">
      Partial results for {[...new Set(partial.map(c => sources[c.source]))].join(", ")}. Earlier imports may appear until sync finishes.
    </p>}
    {error && <p role="alert">{error}</p>}
    {loadError && <p role="alert">{loadError} <button type="button" class="btn" onClick={() => setRevision(v => v + 1)}>Retry</button></p>}
    {!data && !loadError && <p role="status">Loading backlog…</p>}
    {data && !partial.length && !data.items.length && <p>No matching imports.</p>}
    <ul class="backlog-list">
      {data?.items.map(row => <BacklogItem key={row.key}
        row={started[row.key] ? { ...row, taskId: started[row.key]! } : row}
        start={value => void start(value)} starting={starting === row.key} unassigned={projectId === "~unassigned"} />)}
    </ul>
    {data && data.total > data.size && <div class="backlog-pages">
      <button class="btn" type="button" disabled={selection.page <= 1} onClick={() => change({ ...selection, page: selection.page - 1 })}>Previous</button>
      <span>Page {selection.page}</span>
      <button class="btn" type="button" disabled={selection.page * data.size >= data.total} onClick={() => change({ ...selection, page: selection.page + 1 })}>Next</button>
    </div>}
  </section>;
}
