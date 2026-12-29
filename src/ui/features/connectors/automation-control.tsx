import { useEffect, useState } from "preact/hooks";
import type { SourcePollStatus } from "../../../connectors/source-poll-state.ts";
import type { AutomationSource } from "../../../connectors/automation-sources.ts";
import { api } from "@ui/data/api.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { EditRow, EditRowList } from "@ui/shared/components/edit-row.js";

type Source = AutomationSource & { poll?: SourcePollStatus };

function pollHint(poll: SourcePollStatus) {
  const format = (date: string) => new Date(date).toLocaleString();
  const parts = [poll.lastSuccessAt ? "Last success " + format(poll.lastSuccessAt) : "No successful check yet"];
  if (poll.state === "failed" || poll.state === "partial") {
    parts.unshift(poll.state === "failed" ? "Check failed" : "Partial results");
    if (poll.lastAttemptAt) parts.push("Last attempt " + format(poll.lastAttemptAt));
    if (poll.message) parts.push(poll.message);
  }
  if (poll.state !== "paused") parts.push("Next check " + format(poll.nextCheckAt));
  else parts.push("Polling paused");
  return parts.join(" · ");
}

type Props = { id: string; provider: AutomationSource["provider"]; account: string };

export function AutomationControl({ id, provider, account }: Props) {
  const path = "/api/connectors/" + encodeURIComponent(id) + "/automation";
  const [rows, setRows] = useState<Source[]>([]);
  const [editing, setEditing] = useState<AutomationSource | "new" | null>(null);
  const [source, setSource] = useState("");
  const [authors, setAuthors] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = editing && editing !== "new" ? editing : null;
  const label = provider === "github" ? "Repository (owner/name)" : provider === "gitlab" ? "Project ID" : "Subscribed list ID";
  useEffect(() => {
    const abort = new AbortController();
    void api<Source[]>(path, { signal: abort.signal }).then(result => {
      if (!abort.signal.aborted && Array.isArray(result)) setRows(result);
    }).catch(() => { if (!abort.signal.aborted) setError("Could not load automatic planning settings."); });
    return () => abort.abort();
  }, [path]);

  function open(row?: AutomationSource) {
    setEditing(row ?? "new");
    setSource(row?.source ?? "");
    setAuthors(row?.authors.filter(author => author !== row.account).join(", ") ?? "");
    setError("");
  }

  async function save(enabled: boolean, row?: AutomationSource) {
    if (busy) return;
    if (!editing && !row) return;
    if (editing === "new" && rows.some(item => item.source === source.trim().toLowerCase())) {
      setError("This source is already enrolled. Edit its existing entry.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await api<Source[]>(path, {
        method: "POST", body: JSON.stringify({ enabled, revision: row?.revision ?? selected?.revision ?? null, source: row?.source ?? source,
          authors: row?.authors ?? authors.split(/[,\s]+/).filter(Boolean),
          ...(row && { paused: !row.paused }) })
      });
      if (!result) throw Error("Could not save this source.");
      setRows(result);
      setEditing(null);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save this source."); }
    finally { setBusy(false); }
  }

  return <section class="connector-section">
    <h3>Automatic planning · {account}</h3>
    {error && !editing && <p role="alert">{error}</p>}
    <EditRowList>
      {rows.map(row => <EditRow key={row.source} label={row.source} value={row.paused ? "Paused" : "Enabled"}
        hint={row.poll && pollHint(row.poll)}
        disabled={busy} onOpen={() => open(row)}
        aside={<button type="button" class="btn" disabled={busy} onClick={() => void save(true, row)}>
          {row.paused ? "Resume" : "Pause"}
        </button>} />)}
      <EditRow label="Add source" onOpen={() => open()} disabled={busy} />
    </EditRowList>
    {editing && <EditDialog open title={selected ? "Edit automatic planning" : "Enable automatic planning"}
      primaryLabel={selected ? "Save" : "Enable"} busy={busy} error={error} onClose={() => setEditing(null)}
      onSubmit={() => save(true)} {...(selected && { destructive: { label:"Remove source", confirmText:"Stop automatic planning for this source?",
        confirmLabel:"Remove", onConfirm: () => save(false) } })}>
      <EditField label={label} htmlFor="mc-source" hint={provider === "clickup" ? "An MC tag can start planning on the next sync." :
          "Check this source every five minutes, even with the dashboard closed. An MC label can start planning."}>
        <input id="mc-source" class="input" required disabled={!!selected} value={source} onInput={e => setSource(e.currentTarget.value)} />
      </EditField>
      <EditField label="Additional trusted author IDs" htmlFor="mc-authors"
        hint={account + " is trusted. Separate numeric IDs with commas. @mc in a current description or a new comment can start planning."}>
        <input id="mc-authors" class="input" value={authors} onInput={e => setAuthors(e.currentTarget.value)} />
      </EditField>
    </EditDialog>}
  </section>;
}
