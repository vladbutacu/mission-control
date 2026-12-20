import { ui, type ViewName } from "./state.js";
import { includesScope, includesTaskScope, includesTaskActivityScope, type StateScope } from "./scopes.js";

export interface ViewRegistryEntry {
  render: () => void;
  pending?: () => void;
  applyScopes?: (scopes: StateScope[]) => void;
}

function scoped(render: () => void, domains: StateScope[], update = render): ViewRegistryEntry {
  return {
    render,
    applyScopes(scopes) {
      if (domains.some(domain => includesScope(scopes, domain))) update();
    }
  };
}

async function settings(select?: () => void) {
  const { renderSettingsView } = await import("@ui/features/settings/page.js");
  return { pending: () => renderSettingsView(true), ...scoped(() => {
    select?.();
    renderSettingsView();
  }, ["settings", "connectors", "autonomy", "runs"]) };
}

// Loading a module never mounts it. The caller checks the route generation first.
export const VIEW_REGISTRY: Record<ViewName, () => Promise<ViewRegistryEntry>> = {
  assistant: async () => ({ render: (await import("@ui/features/assistant/page.js")).renderAssistant }),
  metrics: async () => scoped((await import("@ui/features/metrics/page.js")).renderMetrics, ["runs", "tasks"]),
  home: async () => {
    const { renderHomeView, updateHomeView } = await import("@ui/features/home/page.js");
    return scoped(renderHomeView, ["intake", "tasks", "settings"], updateHomeView);
  },
  project: async () => {
    const { renderProjectView, updateProjectView } = await import("@ui/features/projects/page.js");
    return scoped(renderProjectView, ["tasks", "intake", "runs", "autonomy", "memory", "chrome"], updateProjectView);
  },
  tasks: async () => {
    const { renderTasksView, updateTasksView } = await import("@ui/features/tasks/page.js");
    return scoped(renderTasksView, ["tasks", "runs", "settings"], updateTasksView);
  },
  task: async () => {
    const detail = await import("@ui/features/tasks/detail/page.js");
    return {
      render: detail.renderTaskDetail,
      applyScopes(scopes) {
        if (includesTaskScope(scopes, ui.taskId)) detail.updateTaskDetailView();
        else if (includesTaskActivityScope(scopes, ui.taskId)) detail.updateTaskActivityView();
      }
    };
  },
  skills: () => settings(() => { ui.settingsSection = "skills"; }),
  connectors: () => settings(() => { ui.settingsSection = "connectors"; }),
  workflows: () => settings(() => { ui.settingsSection = "workflows"; }),
  maintenance: () => settings(() => { ui.settingsSection = "maintenance"; }),
  settings
};
