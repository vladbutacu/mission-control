import type { VNode } from "preact";
import { api } from "@ui/data/api.js";
import { ui, relativeTime } from "@ui/app/state.js";
import { toast } from "@ui/overlays/toast.js";
import { confirm } from "@ui/overlays/confirm.js";
import type { ProjectSummary } from "@ui/app/types.js";

export function ProjectsSection(): VNode {
  const projects = ui.data?.projects ?? [];

  async function handleToggleStatus(project: ProjectSummary): Promise<void> {
    const next = project.status === "active" ? "paused" : "active";
    try {
      await api(`/api/projects/${project.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: next })
      });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to update project.", { tone: "error" });
    }
  }

  async function handleRemoveProject(project: ProjectSummary): Promise<void> {
    const ok = await confirm({
      title: "Remove project?",
      message: `Remove "${project.name}" and delete its autonomy state (quality grades, tech debt, run history).`,
      confirmLabel: "Remove",
      tone: "danger"
    });
    if (!ok) return;
    try {
      await api(`/api/projects/${project.id}`, { method: "DELETE" });
      toast(`Project "${project.name}" removed.`, { tone: "success" });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to remove project.", { tone: "error" });
    }
  }

  async function handleRepointPath(project: ProjectSummary): Promise<void> {
    let pick: { path?: string; canceled?: boolean } | null;
    try {
      pick = await api<{ path?: string; canceled?: boolean }>("/api/projects/pick-folder", {
        method: "POST"
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not open the folder picker.", { tone: "error" });
      return;
    }
    if (!pick || pick.canceled || !pick.path || pick.path === project.repoPath) return;
    try {
      await api(`/api/projects/${project.id}`, {
        method: "PATCH",
        body: JSON.stringify({ repoPath: pick.path })
      });
      toast(`Project "${project.name}" repointed to ${pick.path}.`, { tone: "success" });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to repoint project.", { tone: "error" });
    }
  }

  if (!projects.length) {
    return (
      <div class="catalog-panel">
        <div class="projects-empty">No projects onboarded yet. Use the + next to Projects in the sidebar to select a folder.</div>
      </div>
    );
  }

  return (
    <div class="projects-table-scroll">
    <table class="projects-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Path</th>
          <th>Status</th>
          <th>Last seen</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        {projects.map((project) => (
          <tr key={project.id}>
            <td>{project.name}</td>
            <td><span class="project-repo-path" title={project.repoPath}>{project.repoPath}</span></td>
            <td>
              <span class={`project-status-chip is-${project.status}`}>
                <span class="project-status-dot" />
                {project.status}
              </span>
            </td>
            <td>{relativeTime(project.lastSeenAt || project.updatedAt)}</td>
            <td>
              <div class="project-actions">
                <button
                  class="btn btn-sm btn-ghost"
                  type="button"
                  onClick={() => void handleRepointPath(project)}
                  title="Repoint to a new folder"
                >
                  Repoint
                </button>
                <button
                  class="btn btn-sm btn-ghost"
                  type="button"
                  onClick={() => void handleToggleStatus(project)}
                  title={project.status === "active" ? "Pause" : "Resume"}
                >
                  {project.status === "active" ? "Pause" : "Resume"}
                </button>
                <button
                  class="btn btn-sm btn-danger"
                  type="button"
                  onClick={() => void handleRemoveProject(project)}
                  title="Remove"
                >
                  Remove
                </button>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}
