import type { VNode } from "preact";
import { useState } from "preact/hooks";
import type { HarnessSettings } from "../../../core/settings.ts";
import { api } from "@ui/data/api.js";
import { ui, relativeTime } from "@ui/app/state.js";
import { toast } from "@ui/overlays/toast.js";
import type { ProjectSummary } from "@ui/app/types.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { EditRow, EditRowList } from "@ui/shared/components/edit-row.js";
import { Chip, Icon } from "./chrome.js";

type Pick = { path?: string; canceled?: boolean } | null;

async function pickFolder(): Promise<string | null> {
  try {
    const pick = await api<NonNullable<Pick>>("/api/projects/pick-folder", { method: "POST" });
    return pick && !pick.canceled && pick.path ? pick.path : null;
  } catch (error) {
    toast(error instanceof Error ? error.message : "Could not open the folder picker.", { tone: "error" });
    return null;
  }
}

function ProjectRow({ project }: { project: ProjectSummary }): VNode {
  const [open, setOpen] = useState(false);
  const [repoPath, setRepoPath] = useState(project.repoPath);
  const [status, setStatus] = useState(project.status);
  const [saving, setSaving] = useState(false);

  async function save(): Promise<void> {
    setSaving(true);
    try {
      await api(`/api/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ status, repoPath }) });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
      toast(`Project "${project.name}" saved.`, { tone: "success" });
      setOpen(false);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Failed to update project.", { tone: "error" });
    } finally {
      setSaving(false);
    }
  }

  async function remove(): Promise<void> {
    setSaving(true);
    try {
      await api(`/api/projects/${project.id}`, { method: "DELETE" });
      toast(`Project "${project.name}" removed.`, { tone: "success" });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
      setOpen(false);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Failed to remove project.", { tone: "error" });
      setSaving(false);
    }
  }

  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <EditRow
        label={project.name}
        hint={project.repoPath}
        mono
        value={<><Chip tone={project.status === "active" ? "ok" : "info"}>{project.status}</Chip> {relativeTime(project.lastSeenAt || project.updatedAt)}</>}
        onOpen={() => { setRepoPath(project.repoPath); setStatus(project.status); setError(null); setOpen(true); }}
      />
      <EditDialog
        open={open}
        title={project.name}
        description="Pause it, point it at a new folder, or remove it."
        busy={saving}
        error={error}
        dirty={repoPath !== project.repoPath || status !== project.status}
        onClose={() => setOpen(false)}
        onSubmit={() => {
          if (!repoPath.trim()) { setError("A path is required."); return; }
          return save();
        }}
        destructive={{
          label: "Remove project…",
          confirmText: "This deletes its autonomy state (quality grades, tech debt, run history).",
          confirmLabel: "Remove project",
          onConfirm: remove
        }}
      >
        <EditField label="Path" htmlFor={`settings-path-${project.id}`}>
          <span class="settings-input-row">
            <input id={`settings-path-${project.id}`} class="input" value={repoPath} onInput={(e) => setRepoPath(e.currentTarget.value)} />
            <button type="button" class="btn" onClick={() => void pickFolder().then((path) => { if (path) setRepoPath(path); })}>
              <Icon name="folder" size={14} /> Browse…
            </button>
          </span>
        </EditField>
        <EditField label="Status" htmlFor={`settings-status-${project.id}`}>
          <select id={`settings-status-${project.id}`} class="select" value={status}
            onChange={(e) => setStatus(e.currentTarget.value as ProjectSummary["status"])}>
            <option value="active">Active</option>
            <option value="paused">Paused</option>
          </select>
        </EditField>
      </EditDialog>
    </>
  );
}

/** Projects → Repositories: the onboarded repositories, one clickable row each. */
export function RepositoriesSection(): VNode {
  const projects = ui.data?.projects ?? [];
  return (
    <EditRowList title="Repositories" description="Onboarded repositories. Click one to pause, repoint or remove it.">
      {projects.length ? projects.map((project) => <ProjectRow key={project.id} project={project} />) : (
        <p class="settings-muted">No projects onboarded yet. Use the + next to Projects in the sidebar to select a folder.</p>
      )}
    </EditRowList>
  );
}

/** Projects → Projects directory: the folder where projects live, not the repositories list. */
export function DirectorySection({ settings, applyPatch }: {
  settings: HarnessSettings;
  applyPatch: (patch: Partial<HarnessSettings>, silent?: boolean) => Promise<void>;
}): VNode {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(settings.projectsRoot);
  const hint = "Scanned when you type @ paths or rebuild the memory index.";
  return (
    <EditRowList title="Projects directory" description="The folder where your projects live. It does not change which repositories are onboarded.">
      <EditRow label="Projects directory" hint={hint} mono value={settings.projectsRoot || "Not set"}
        onOpen={() => { setValue(settings.projectsRoot); setOpen(true); }} />
      <EditDialog
        open={open}
        title="Projects directory"
        description="Folder scanned when you type @ paths or rebuild the memory index."
        dirty={value !== settings.projectsRoot}
        onClose={() => setOpen(false)}
        onSubmit={async () => { await applyPatch(value.trim() ? { projectsRoot: value.trim() } : {}, false); setOpen(false); }}
      >
        <EditField label="Folder" htmlFor="settings-projects-root">
          <span class="settings-input-row">
            <input id="settings-projects-root" class="input" value={value} placeholder="~/repos" onInput={(e) => setValue(e.currentTarget.value)} />
            <button type="button" class="btn" onClick={() => void pickFolder().then((path) => { if (path) setValue(path); })}>
              <Icon name="folder" size={14} /> Browse…
            </button>
          </span>
        </EditField>
      </EditDialog>
    </EditRowList>
  );
}
