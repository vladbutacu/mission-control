import { BudgetFields } from "@ui/shared/components/budget-fields.js";
import { budgetDraft, parseBudgetDraft } from "@ui/shared/budget-draft.js";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { ProjectSummary } from "@ui/app/types.js";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { icon } from "@ui/shell/icons.js";

export async function pickProjectFolder(): Promise<string | null> {
  try {
    const pick = await api<{ path?: string }>("/api/projects/pick-folder", { method: "POST" });
    return pick?.path ?? null;
  } catch (error) {
    toast(error instanceof Error ? error.message : "Could not open the folder picker.", { tone: "error" });
    return null;
  }
}

let openCount = 0;

export function openProjectDialog(project?: ProjectSummary): void {
  const host = document.getElementById("projectDialogHost");
  if (host) render(<ProjectDialog key={++openCount} project={project} />, host);
}

function ProjectDialog({ project }: { project: ProjectSummary | undefined }) {
  const initialName = project?.name ?? "";
  const initialPath = project?.repoPath ?? "";
  const initialUrl = project?.repositoryUrl ?? "";
  const initialStatus = project?.status ?? "active";
  const [open, setOpen] = useState(true);
  const [name, setName] = useState(initialName);
  const [repoPath, setRepoPath] = useState(initialPath);
  const [repositoryUrl, setRepositoryUrl] = useState(initialUrl);
  const [status, setStatus] = useState(initialStatus);
  const [initialSignoff, setInitialSignoff] = useState<boolean>();
  const [dcoSignoff, setDcoSignoff] = useState(false);
  const [signoffLoadFailed, setSignoffLoadFailed] = useState(false);
  const [environment, setEnvironment] = useState(project?.delivery?.environment ?? "");
  const [check, setCheck] = useState(project?.delivery?.check ?? "");
  const deliveryChanged = environment !== (project?.delivery?.environment ?? "") || check !== (project?.delivery?.check ?? "");
  const [budgetEnabled, setBudgetEnabled] = useState(Boolean(project?.executionBudget));
  const [budget, setBudget] = useState(() => budgetDraft(project?.executionBudget));
  const budgetChanged = budgetEnabled !== Boolean(project?.executionBudget) ||
    (budgetEnabled && JSON.stringify(budget) !== JSON.stringify(budgetDraft(project?.executionBudget)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameChanged = name.trim() !== initialName;
  const pathChanged = repoPath.trim() !== initialPath;
  const urlChanged = repositoryUrl.trim() !== initialUrl;
  const statusChanged = status !== initialStatus;
  const signoffChanged = !pathChanged && initialSignoff !== undefined && dcoSignoff !== initialSignoff;
  const dirty = deliveryChanged || nameChanged || pathChanged || urlChanged || statusChanged || signoffChanged || budgetChanged;
  const endpoint = project ? `/api/projects/${encodeURIComponent(project.id)}` : "/api/projects";

  useEffect(() => {
    if (!project || !open) return;
    let active = true;
    void api<{ dcoSignoff: boolean }>(`${endpoint}/git-options`).then((options) => {
      if (!active || !options) return;
      setInitialSignoff(options.dcoSignoff);
      setDcoSignoff(options.dcoSignoff);
    }).catch(() => { if (active) setSignoffLoadFailed(true); });
    return () => { active = false; };
  }, [endpoint, open]);

  function finish(message: string): void {
    setOpen(false);
    toast(message, { tone: "success" });
    document.dispatchEvent(new CustomEvent("harness:refresh"));
  }

  async function save(): Promise<void> {
    if (!repoPath.trim()) {
      setError("Enter a local path.");
      return;
    }
    if (project && !name.trim()) {
      setError("Enter a project name.");
      return;
    }
    if (project && !dirty) {
      setOpen(false);
      return;
    }
    setBusy(true);
    setError(null);
    let executionBudget: ReturnType<typeof parseBudgetDraft> | null;
    try { executionBudget = budgetEnabled ? parseBudgetDraft(budget) : null; }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Invalid budget."); setBusy(false); return; }
    const fields = project ? {
      ...(deliveryChanged ? { delivery: environment.trim() ? { environment: environment.trim(), check: check.trim() } : null } : {}),
      ...(budgetChanged ? { executionBudget } : {}),
      ...(nameChanged ? { name } : {}),
      ...(pathChanged ? { repoPath } : {}),
      ...(urlChanged ? { repositoryUrl } : {}),
      ...(statusChanged ? { status } : {}),
      ...(signoffChanged ? { dcoSignoff, repoPath: initialPath } : {})
    } : { name, repoPath, repositoryUrl };
    try {
      const saved = await api<ProjectSummary>(endpoint, {
        method: project ? "PATCH" : "POST", body: JSON.stringify(fields)
      });
      if (!saved) throw new Error("The project could not be saved.");
      finish(`Project "${saved.name}" ${project ? "saved" : "added"}.`);
    } catch (error) {
      setError(error instanceof Error ? error.message : "The project could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (!project) return;
    setBusy(true);
    setError(null);
    try {
      await api(endpoint, { method: "DELETE" });
      finish(`Project "${project.name}" removed.`);
    } catch (error) {
      setError(error instanceof Error ? error.message : "The project could not be removed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditDialog
      open={open}
      title={project ? project.name : "Add project"}
      primaryLabel={project ? "Save" : "Add project"}
      busy={busy}
      dirty={dirty}
      error={error}
      onClose={() => setOpen(false)}
      onSubmit={save}
      {...(project ? { destructive: {
        label: "Remove project…",
        confirmText: "This deletes its autonomy state (quality grades, tech debt, run history).",
        confirmLabel: "Remove project",
        onConfirm: remove
      } } : {})}
    >
      <CheckoutFields name={name} setName={setName} repoPath={repoPath} setRepoPath={setRepoPath} editing={Boolean(project)} />
      <EditField label="GitHub or GitLab repository URL (optional)" htmlFor="project-dialog-url">
        <input id="project-dialog-url" class="input" type="url" value={repositoryUrl}
          placeholder="https://github.com/owner/repository" onInput={(e) => setRepositoryUrl(e.currentTarget.value)} />
      </EditField>
      {project ? (
        <div class="edit-field">
          <label class="settings-check">
            <input type="checkbox" checked={!pathChanged && dcoSignoff}
              disabled={busy || pathChanged || initialSignoff === undefined}
              aria-describedby="project-dco-hint" onChange={(e) => setDcoSignoff(e.currentTarget.checked)} />
            <span>Add DCO sign-off to commits</span>
          </label>
          <p id="project-dco-hint" class="edit-field-hint">
            {pathChanged ? "Save the new path before changing sign-off." : signoffLoadFailed
              ? "Could not read the Git setting." : "Use this repository’s configured Git identity to certify contributions."}
          </p>
        </div>
      ) : null}
      {project && <>
        <EditField label="Deployment environment" htmlFor="delivery-environment">
          <input id="delivery-environment" class="input" placeholder="Optional" value={environment}
            onInput={e => setEnvironment(e.currentTarget.value)} />
        </EditField>
        {environment && <EditField label="Validation check prefix" htmlFor="delivery-check">
          <input id="delivery-check" class="input" value={check} onInput={e => setCheck(e.currentTarget.value)} />
          <small>{check || "check"}:{environment}:&lt;deployment ID&gt;</small>
        </EditField>}
      </>}
      {project && <div class="edit-field">
        <label class="settings-check">
          <input type="checkbox" checked={budgetEnabled} onChange={event => setBudgetEnabled(event.currentTarget.checked)} />
          <span>Limit task execution</span>
        </label>
        {budgetEnabled && <BudgetFields draft={budget} onChange={setBudget} prefix="project-budget-" />}
      </div>}
      {project ? (
        <EditField label="Status" htmlFor="project-dialog-status">
          <select id="project-dialog-status" class="select" value={status}
            onChange={(e) => setStatus(e.currentTarget.value as ProjectSummary["status"])}>
            <option value="active">Active</option>
            <option value="paused">Paused</option>
          </select>
        </EditField>
      ) : null}
    </EditDialog>
  );
}

export function CheckoutFields({ name, setName, repoPath, setRepoPath, editing = false }: {
  name: string; setName: (name: string) => void; repoPath: string; setRepoPath: (path: string) => void; editing?: boolean;
}) {
  return <>
      <EditField label={editing ? "Name" : "Name (optional)"} htmlFor="project-dialog-name">
        <input id="project-dialog-name" class="input" value={name} onInput={(e) => setName(e.currentTarget.value)} />
      </EditField>
      <EditField label="Path" htmlFor="project-dialog-path">
        <span class="settings-input-row">
          <input id="project-dialog-path" class="input" value={repoPath} onInput={(e) => setRepoPath(e.currentTarget.value)} />
          <button type="button" class="btn" onClick={() => void pickProjectFolder().then(path => { if (path) setRepoPath(path); })}>
            <span dangerouslySetInnerHTML={{ __html: icon("folder", 14) }} /> Browse…
          </button>
        </span>
      </EditField>
  </>;
}
