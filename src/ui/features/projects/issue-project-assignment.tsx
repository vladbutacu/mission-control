import { useEffect, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { refreshBacklogCounts } from "@ui/shell/backlog-counts.js";
import type { Row } from "@ui/shared/components/issue-details.js";

type Project = { id: string; name: string; status: string };
type Preview = { name: string; repoPath: string; revision: string; signal?: string };

export function IssueProjectAssignment({ row, close, refresh }: { row: Row; close: () => void; refresh: () => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState(row.overrideProjectId ?? "");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void api<Project[]>("/api/projects").then(value => setProjects(value ?? []))
      .catch(cause => setError(cause instanceof Error ? cause.message : "Could not load projects."));
  }, []);
  async function submit() {
    if (busy) return;
    setBusy(true);
    setError("");
    const choice = { connectionId: row.connectionId, key: row.startKey, projectId: projectId || null };
    try {
      if (!preview) {
        const result = await api<Preview>("/api/projects/backlog/issue-assignment", {
          method: "POST", body: JSON.stringify({ ...choice, action: "preview" })
        });
        if (!result) throw Error("Could not verify the destination.");
        setPreview(result);
        return;
      }
      await api("/api/projects/backlog/issue-assignment", {
        method: "POST", body: JSON.stringify({ ...choice, action: "confirm", revision: preview.revision })
      });
      refresh();
      void refreshBacklogCounts();
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not change the assignment.");
      setPreview(null);
      refresh();
    } finally { setBusy(false); }
  }
  return <EditDialog open title="Assign issue" description={row.title} busy={busy} error={error || null}
    primaryLabel={preview ? "Confirm assignment" : "Review assignment"} onSubmit={submit} onClose={close}>
    {preview ? <>
      <strong>{preview.name}</strong>
      {preview.repoPath && <code style={{ overflowWrap: "anywhere" }}>{preview.repoPath}</code>}
      <p>{preview.signal ? `Verified request: ${preview.signal}. Eligible sync may start planning.` : "Saving this assignment starts no work."}</p>
      <button type="button" class="btn" onClick={() => setPreview(null)}>Change destination</button>
    </> : <EditField label="Destination" htmlFor="issue-project">
      <select id="issue-project" class="select" value={projectId} onChange={event => setProjectId(event.currentTarget.value)}>
        <option value="">Source default{row.defaultProjectName ? ` (${row.defaultProjectName})` : " (Unassigned)"}</option>
        {projects.filter(p => p.status === "active").map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </EditField>}
  </EditDialog>;
}
