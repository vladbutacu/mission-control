import type { VNode } from "preact";
import { useState } from "preact/hooks";
import type { HarnessSettings } from "../../../core/settings.ts";
import { api } from "@ui/data/api.js";
import { ui, relativeTime } from "@ui/app/state.js";
import { toast } from "@ui/overlays/toast.js";
import type { ProjectSummary } from "@ui/app/types.js";
import { Chip, EditDialog, Icon, RowButton, SettingsBlock } from "./chrome.js";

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

  return (
    <>
      <RowButton
        label={project.name}
        description={project.repoPath}
        value={<><Chip tone={project.status === "active" ? "ok" : "info"}>{project.status}</Chip> {relativeTime(project.lastSeenAt || project.updatedAt)}</>}
        onOpen={() => { setRepoPath(project.repoPath); setStatus(project.status); setOpen(true); }}
      />
      {open ? (
        <EditDialog
          title={project.name}
          description="Pause it, point it at a new folder, or remove it."
          saving={saving}
          saveDisabled={!repoPath.trim()}
          onClose={() => setOpen(false)}
          onSave={save}
          danger={{
            label: "Remove project…",
            confirmText: "This deletes its autonomy state (quality grades, tech debt, run history).",
            confirmLabel: "Remove project",
            onConfirm: remove
          }}
        >
          <label class="settings-field">
            <span>Path</span>
            <span class="settings-input-row">
              <input class="input" value={repoPath} onInput={(e) => setRepoPath(e.currentTarget.value)} />
              <button type="button" class="btn" onClick={() => void pickFolder().then((path) => { if (path) setRepoPath(path); })}>
                <Icon name="folder" size={14} /> Browse…
              </button>
            </span>
          </label>
          <label class="settings-field">
            <span>Status</span>
            <select class="select" value={status} onChange={(e) => setStatus(e.currentTarget.value as ProjectSummary["status"])}>
              <option value="active">Active</option>
              <option value="paused">Paused</option>
            </select>
          </label>
        </EditDialog>
      ) : null}
    </>
  );
}

/** Projects → Repositories: the onboarded repositories, one clickable row each. */
export function RepositoriesSection(): VNode {
  const projects = ui.data?.projects ?? [];
  return (
    <SettingsBlock title="Repositories" help="Onboarded repositories. Click one to pause, repoint or remove it.">
      {projects.length ? (
        <div class="settings-rows">{projects.map((project) => <ProjectRow key={project.id} project={project} />)}</div>
      ) : (
        <p class="settings-muted">No projects onboarded yet. Use the + next to Projects in the sidebar to select a folder.</p>
      )}
    </SettingsBlock>
  );
}

/** Projects → Projects directory: the folder where projects live, not the repositories list. */
export function DirectorySection({ settings, applyPatch }: {
  settings: HarnessSettings;
  applyPatch: (patch: Partial<HarnessSettings>, silent?: boolean) => Promise<void>;
}): VNode {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(settings.projectsRoot);
  return (
    <SettingsBlock title="Projects directory" help="The folder where your projects live. It does not change which repositories are onboarded.">
      <div class="settings-rows">
        <RowButton
          label="Projects directory"
          description="Scanned when you type @ paths or rebuild the memory index."
          value={<span class="settings-mono">{settings.projectsRoot || "Not set"}</span>}
          onOpen={() => { setValue(settings.projectsRoot); setOpen(true); }}
        />
      </div>
      {open ? (
        <EditDialog
          title="Projects directory"
          description="Folder scanned when you type @ paths or rebuild the memory index."
          onClose={() => setOpen(false)}
          onSave={async () => { await applyPatch(value.trim() ? { projectsRoot: value.trim() } : {}, false); setOpen(false); }}
        >
          <label class="settings-field">
            <span>Folder</span>
            <span class="settings-input-row">
              <input class="input" value={value} placeholder="~/repos" onInput={(e) => setValue(e.currentTarget.value)} />
              <button type="button" class="btn" onClick={() => void pickFolder().then((path) => { if (path) setValue(path); })}>
                <Icon name="folder" size={14} /> Browse…
              </button>
            </span>
          </label>
        </EditDialog>
      ) : null}
    </SettingsBlock>
  );
}
