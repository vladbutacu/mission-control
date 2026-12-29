import { useEffect, useState } from "preact/hooks";
import type { AssignmentGroup, AssignmentPreview, PlacementReason } from "../../../shared/source-assignment.ts";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { backlogCounts, refreshBacklogCounts } from "@ui/shell/backlog-counts.js";
import { EditRow, EditRowList } from "@ui/shared/components/edit-row.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { CheckoutFields, openProjectDialog } from "./project-dialog.js";
import { sourceLabel, takeSourceGroup } from "./source-focus.js";
import { toast } from "@ui/overlays/toast.js";

const reasons: Record<PlacementReason, string> = {
  unmatched: "No linked project",
  ambiguous: "Multiple checkouts match",
  paused: "Project paused",
  missing: "Project or checkout unavailable",
  permissions: "Check account access and sync again",
  conflict: "Project linked to another account",
  membership: "Check overlapping ClickUp lists",
  changed: "Repository link changed"
};

function submit<T>(body: object) {
  return api<T>("/api/projects/backlog/assignment", { method: "POST", body: JSON.stringify(body) });
}

function refresh() {
  requestRefresh();
  void refreshBacklogCounts();
  document.dispatchEvent(new Event("harness:backlog-invalidated"));
}

function AssignmentDialog({ group, close }: { group: AssignmentGroup; close: () => void }) {
  const projects = ui.data?.projects ?? [];
  const repair = projects.find(p => p.id === group.repairProjectId);
  const canBind = !["permissions", "membership"].includes(group.reason);
  const [projectId, setProjectId] = useState("");
  const [name, setName] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [preview, setPreview] = useState<AssignmentPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choice = projectId === "~new" ? { repoPath, name } : { projectId };
  async function save() {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      if (!preview) {
        if (!projectId) throw Error("Choose a project or create one.");
        const result = await submit<AssignmentPreview>({ action: "preview", id: group.id, ...choice });
        if (!result) throw Error("Could not verify the destination.");
        setPreview(result);
        return;
      }
      const result = await submit<{ projectId: string; retryBinding?: boolean }>({
        action: "confirm", id: group.id, ...choice, revision: preview.revision
      });
      if (!result?.projectId) throw Error("Could not confirm the assignment.");
      if (result.retryBinding) {
        setProjectId(result.projectId);
        setError(`Created ${preview.name}. Review the existing project to retry the link.`);
        setPreview(null);
      } else {
        close();
        toast(`Linked to ${preview.name}.`, { tone: "success" });
      }
      refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update the source.");
      setPreview(null);
      refresh();
    } finally { setBusy(false); }
  }
  return <EditDialog open title={sourceLabel(group)} description={group.account} busy={busy} error={error || null}
    primaryLabel={preview ? projectId === "~new" ? "Create and link" : "Link project" : "Review assignment"}
    readOnly={!canBind} onSubmit={save} onClose={close}>
    <p>{reasons[group.reason]} · {preview?.count ?? group.count} {group.count === 1 ? "import" : "imports"}</p>
    {!preview && <ul>{group.examples.map((item, index) => <li key={index}>{item}</li>)}</ul>}
    {preview ? <>
      <strong>{preview.name}</strong>
      <code style={{ overflowWrap: "anywhere" }}>{preview.repoPath}</code>
      <p>Link all imports from this source on this account. Existing tickets and merge access stay unchanged.</p>
      <p>Nothing starts now. {preview.signals} request signals in cached labels and descriptions.
        {group.provider === "clickup" ? " Scheduled sync currently checks @omc in descriptions and comments." : " Start planning from Backlog."}</p>
      <button class="btn" type="button" disabled={busy} onClick={() => setPreview(null)}>Change destination</button>
    </> : <>
      {repair && <button class="btn" type="button" onClick={() => { close(); openProjectDialog(repair); }}>Edit {repair.name}</button>}
      {(!canBind || group.reason === "conflict") &&
        <a href={`#/settings?section=connectors&provider=${group.provider}&account=${encodeURIComponent(group.connectionId)}`}
          onClick={close}>Review connection</a>}
      {canBind && <EditField label="Destination" htmlFor="source-project">
        <select id="source-project" class="select" value={projectId} onChange={event => setProjectId(event.currentTarget.value)}>
          <option value="">Link existing…</option>
          {projects.filter(p => p.status === "active").map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          <option value="~new">Create project…</option>
        </select>
      </EditField>}
      {projectId === "~new" && <CheckoutFields name={name} setName={setName} repoPath={repoPath} setRepoPath={setRepoPath} />}
    </>}
  </EditDialog>;
}

export function SourceAssignments() {
  const [groups, setGroups] = useState(() => backlogCounts()?.groups ?? []);
  const [selected, setSelected] = useState(() => takeSourceGroup());
  const [busy, setBusy] = useState("");
  useEffect(() => {
    const read = () => {
      const counts = backlogCounts();
      if (counts) setGroups(counts.groups ?? []);
    };
    document.addEventListener("harness:backlog-counts", read);
    read();
    return () => document.removeEventListener("harness:backlog-counts", read);
  }, []);
  const current = groups.find(group => group.id === selected);
  async function later(id: string) {
    setBusy(id);
    try {
      await submit({ action: "later", id });
      await refreshBacklogCounts();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not defer this source.", { tone: "error" });
    } finally { setBusy(""); }
  }
  if (!groups.length) return null;
  return <EditRowList title="Choose a project">
    {groups.map(group => <EditRow key={group.id} label={sourceLabel(group)} hintId={"hint-" + group.id}
      hint={group.account + " · " + reasons[group.reason]} value={group.count + (group.count === 1 ? " import" : " imports")}
      onOpen={() => setSelected(group.id)} aside={group.deferred ? null :
        <button type="button" class="btn" disabled={!!busy} onClick={() => void later(group.id)}>Later</button>} />)}
    {current && <AssignmentDialog key={current.id} group={current} close={() => setSelected(undefined)} />}
  </EditRowList>;
}
