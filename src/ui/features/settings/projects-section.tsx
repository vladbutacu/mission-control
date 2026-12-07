import type { VNode } from "preact";
import { useState } from "preact/hooks";
import type { HarnessSettings } from "../../../core/settings.ts";
import { ui, relativeTime } from "@ui/app/state.js";
import { openProjectDialog, pickProjectFolder } from "@ui/features/projects/project-dialog.js";
import type { ProjectSummary } from "@ui/app/types.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { EditRow, EditRowList } from "@ui/shared/components/edit-row.js";
import { Chip, Icon } from "./chrome.js";

function ProjectRow({ project }: { project: ProjectSummary }): VNode {
  return (
    <EditRow
      label={project.name}
      hint={project.repoPath}
      mono
      value={<><Chip tone={project.status === "active" ? "ok" : "info"}>{project.status}</Chip> {relativeTime(project.lastSeenAt || project.updatedAt)}</>}
      onOpen={() => openProjectDialog(project)}
    />
  );
}

/** Projects → Repositories: the onboarded repositories, one clickable row each. */
export function RepositoriesSection(): VNode {
  const projects = ui.data?.projects ?? [];
  return (
    <EditRowList title="Repositories">
      {projects.length ? projects.map((project) => <ProjectRow key={project.id} project={project} />) : (
        <p class="settings-muted">No projects onboarded yet. Use the + next to Projects in the sidebar to add one.</p>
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
  return (
    <EditRowList title="Projects directory">
      <EditRow label="Search folder" mono value={settings.projectsRoot || "Not set"}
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
            <button type="button" class="btn" onClick={() => void pickProjectFolder().then((path) => { if (path) setValue(path); })}>
              <Icon name="folder" size={14} /> Browse…
            </button>
          </span>
        </EditField>
      </EditDialog>
    </EditRowList>
  );
}
