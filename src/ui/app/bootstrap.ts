import { applyMenuLaunch } from "./menu-launch.js";
import { watchPriorities } from "@ui/features/home/priorities.js";
import { refreshBacklogCounts } from "@ui/shell/backlog-counts.js";
import { bindJobReviewNavigation } from "@ui/features/autonomy/job-review-panel.js";
import { DashboardLoginRequired } from "@ui/data/api.js";
import { readDashboardShell, watchAssistant } from "./assistant-capability.js";
import { toast } from "@ui/overlays/toast.js";
import { initialState, routeDomains } from "@ui/data/route-state.js";
import { destination, invalidateDestinations } from "@ui/data/destination.js";
import { showDestination, showRouteStatus } from "./route-status.js";
import { createScopedRefresh } from "@ui/data/scoped-refresh.js";
import { $ } from "@ui/shell/dom.js";
import { ui, setTheme } from "@ui/app/state.js";
import { onChange, parseHash, navigate } from "@ui/app/router.js";
import { renderAppBar, renderRail, updateChromeCounts, updateConnectionStatus } from "@ui/shell/layout.js";
import { restoreRailWidthEarly, setupRailResize } from "@ui/shell/rail-resize.js";
import { setWorkflowChoices } from "@ui/overlays/slideover.js";
import { openPalette, refreshPalette } from "@ui/overlays/palette.js";
import { dismissTopmostOverlay, hasOpenOverlay } from "@ui/overlays/dialog.js";
import { openShortcuts } from "@ui/overlays/shortcuts.js";
import { initTargetSuggest } from "@ui/overlays/target-suggest.js";
import { startVersionPolling } from "@ui/shell/update-pill.js";
import { connectStateEvents, onConnectionChange } from "@ui/data/events.js";
import {
  includesScope,
  scopesForView,
  includesTaskActivityScope,
  includesTaskScope,
  type StateScope
} from "@ui/app/scopes.js";
import { userIsEditing } from "@ui/shell/focus.js";
import type { AppState } from "@ui/app/types.js";
import { VIEW_REGISTRY, type ViewRegistryEntry } from "./registry.js";
import { browserNotificationController } from "@ui/features/home/browser-notifications.js";

parseHash();
restoreRailWidthEarly();

const refresh = createScopedRefresh(() => ui.data, (next, scopes) => {
  invalidateDestinations(scopes);
  const affected = scopesForView(scopes, ui.view, ui.data?.jobReviews, next.jobReviews);
  if (includesScope(scopes, "connectors") || next.projects !== ui.data?.projects) invalidateBacklog();
  const initialTasks = !ui.tasksReady && next.tasks !== ui.data?.tasks;
  if (next.tasks !== ui.data?.tasks) ui.tasksReady = true;
  applyState(next);
  if (initialTasks && ui.view === "metrics" && !affected.includes("runs")) renderChrome();
  else applyScopes(affected);
}, loadDestination);

function invalidateBacklog() {
  void refreshBacklogCounts();
  document.dispatchEvent(new Event("harness:backlog-invalidated"));
}

let reviewRefresh: number | undefined;

function applyState(data: AppState): void {
  // CLI review decisions happen outside the server event stream.
  if (!data.jobReviews?.length) {
    window.clearTimeout(reviewRefresh);
    reviewRefresh = undefined;
  } else if (reviewRefresh === undefined) {
    reviewRefresh = window.setTimeout(() => {
      reviewRefresh = undefined;
      refresh.schedule(["tasks", "autonomy"]);
    }, 30_000);
  }
  ui.data = data;
  if (ui.tasksReady) void browserNotificationController.sync(data.tasks, data.jobReviews);
  document.dispatchEvent(new Event("harness:state-applied"));
  setWorkflowChoices((data.workflows ?? []).filter(w => !w.supersededBy).map((w) => ({ id: w.id, name: w.name })));
  const theme = data.settings?.theme;
  if (theme === "dark" || theme === "light") {
    setTheme(theme);
  }
  refreshPalette();
}

function renderChrome(): void {
  updateChromeCounts();
  if (ui.data) renderRail();
}

let generation = 0;
let mounted: ViewRegistryEntry | undefined;

function showRetry(message?: string): void {
  mounted = undefined;
  showRouteStatus("failed", () => {
    showDestination();
    refresh.full();
  }, message);
}

async function renderCurrentView(): Promise<void> {
  const version = ++generation;
  if (!ui.data) return showDestination();
  if (ui.view === "assistant" && !ui.assistantEnabled) return showRouteStatus("unavailable");
  try {
    const entry = await VIEW_REGISTRY[ui.view]();
    if (version !== generation) return;
    entry.render();
    mounted = entry;
    focusNewTask();
  } catch {
    if (version === generation) showRetry();
  }
}

function render(): void {
  renderChrome();
  void renderCurrentView();
}

function applyScopes(scopes: StateScope[]): void {
  if (includesScope(scopes, "all")) {
    render();
    return;
  }

  const activityOnly =
    ui.view === "task" &&
    includesTaskActivityScope(scopes, ui.taskId) &&
    !includesTaskScope(scopes, ui.taskId) &&
    !includesScope(scopes, "chrome") &&
    !includesScope(scopes, "tasks");

  if (activityOnly) {
    mounted?.applyScopes?.(scopes);
    return;
  }

  if (includesScope(scopes, "chrome") || includesScope(scopes, "tasks") || includesScope(scopes, "settings")) {
    renderChrome();
  }

  mounted?.applyScopes?.(scopes);
}

let currentRoute = window.location.hash;

async function loadDestination(request: AbortSignal, force: boolean) {
  const version = ++generation;
  const domains = routeDomains(ui);
  if (force) invalidateDestinations(["all"]);
  const { ready, update } = destination(ui, request);
  const active = () => !request.aborted && version === generation;
  const first = !ui.data;
  const shell = first || force ? readDashboardShell(AbortSignal.any([request, AbortSignal.timeout(15000)])).then(data => {
    if (!active()) return;
    setTheme(data.theme);
    const base = ui.data ?? initialState(data.projects);
    ui.data = { ...base, projects: data.projects };
    if (base.settings) ui.data.settings = { ...base.settings, theme: data.theme };
    renderChrome();
    invalidateBacklog();
    if (first) applyMenuLaunch();
    if (first && newTaskPending) startNewTask();
  }) : undefined;
  const entry = VIEW_REGISTRY[ui.view]();
  let painted = false;
  function paint(view: ViewRegistryEntry) {
    if (ui.view === "assistant" && !ui.assistantEnabled) return showRouteStatus("unavailable");
    view.render();
    mounted = view;
    painted = true;
    focusNewTask();
  }
  try {
    const viewReady = Promise.all([entry, shell]).then(([view]) => {
      if (active()) {
        if (ready && !force) paint(view);
        else if (!mounted) (view.pending ?? showDestination)();
      }
      return view;
    });
    const [view, patch] = await Promise.all([viewReady, update]);
    if (!active() || !ui.data) return;
    if (domains.includes("tasks")) ui.tasksReady = true;
    if (patch || first || force) {
      applyState(patch ? patch(ui.data) : ui.data);
      renderChrome();
    }
    if (!painted || patch) paint(view);
    if (!domains.includes("tasks") && (!ui.tasksReady || force)) refresh.schedule(["tasks"]);
    if (ui.view === "home" && (!ui.data.settings || force)) refresh.schedule(["settings"]);
  } catch (error) {
    if (!active()) return;
    generation++;
    const message = error instanceof DashboardLoginRequired ? error.message : undefined;
    if (mounted) toast(message ?? "Couldn’t refresh this page. Showing previous data.", { tone: "error" });
    else showRetry(message);
  }
}

onChange(() => {
  if (currentRoute === window.location.hash) return;
  currentRoute = window.location.hash;
  mounted = undefined;
  if (ui.view !== "project") newTaskPending = false;
  renderChrome();
  void refresh.navigate();
});

watchAssistant(() => {
  renderChrome();
  if (ui.view === "assistant") void renderCurrentView();
}, () => toast("Couldn’t refresh Assistant. Reopen Assistant to retry.", { tone: "error" }));

function refreshAttention() {
  renderChrome();
  if (ui.view === "home" || ui.view === "project") mounted?.applyScopes?.(["tasks"]);
}
watchPriorities(refreshAttention);
document.addEventListener("harness:backlog-counts", () => {
  renderChrome();
  if (ui.view === "home") mounted?.applyScopes?.(["tasks"]);
});
document.addEventListener("harness:refresh", () => {
  refresh.full();
});
document.addEventListener("harness:refresh-render", () => {
  renderChrome();
  if (mounted) void renderCurrentView();
});
document.addEventListener("harness:open-palette", () => {
  if (!hasOpenOverlay()) openPalette();
});
let newTaskPending = false;

function startNewTask(): void {
  newTaskPending = true;
  if (!ui.data) return;
  const project = ui.data.projects?.[0];
  if (!project) {
    newTaskPending = false;
    navigate("home");
    return;
  }
  navigate("project", project.id, { projectTab: "overview" });
  focusNewTask();
}

function focusNewTask(): void {
  const input = $("#intakeInput");
  if (newTaskPending && ui.view === "project" && input) {
    newTaskPending = false;
    input.focus();
  }
}

document.addEventListener("harness:new-task", startNewTask);
document.addEventListener("harness:new-project", () => {
  void import("@ui/features/projects/project-dialog.js").then((m) => m.openProjectDialog());
});
document.addEventListener("harness:edit-project", (event) => {
  const { projectId } = (event as CustomEvent<{ projectId: string }>).detail;
  const project = ui.data?.projects?.find(project => project.id === projectId);
  if (project) void import("@ui/features/projects/project-dialog.js").then((m) => m.openProjectDialog(project));
});
document.addEventListener("harness:capture-memory", (event) => {
  const detail = (event as CustomEvent<{ projectId?: string }>).detail;
  void import("@ui/features/memory/note-dialog.js").then(m => m.openCaptureMemory(detail?.projectId));
});

document.addEventListener("harness:open-task", (event) => {
  const detail = (event as CustomEvent<{ taskId?: string }>).detail;
  if (detail?.taskId) navigate("task", detail.taskId);
});

bindJobReviewNavigation();

document.addEventListener("harness:open-settings", () => {
  navigate("settings");
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    void browserNotificationController.sync(ui.data?.tasks ?? [], ui.data?.jobReviews);
  } else if (!userIsEditing()) {
    refresh.full();
  }
});

let goPrefix = false;

document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;
  const inField =
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable;

  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (!hasOpenOverlay()) openPalette();
    return;
  }

  if (!inField && event.key === "?" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    openShortcuts();
    return;
  }

  if (inField) return;

  if (goPrefix) {
    const map: Record<string, () => void> = {
      h: () => navigate("home"),
      t: () => navigate("home"),
      s: () => navigate("skills"),
      c: () => navigate("connectors"),
      m: () => navigate("maintenance")
    };
    const fn = map[event.key.toLowerCase()];
    if (fn) fn();
    goPrefix = false;
    return;
  }

  if (event.key.toLowerCase() === "g") {
    goPrefix = true;
    setTimeout(() => (goPrefix = false), 1200);
    return;
  }

  if (event.key.toLowerCase() === "n") {
    event.preventDefault();
    startNewTask();
    return;
  }

  if (event.key === "Escape") {
    if (dismissTopmostOverlay()) {
      event.preventDefault();
    }
  }
});

initTargetSuggest();
onConnectionChange((connected) => {
  if (!connected && mounted) refresh.reset();
  updateConnectionStatus(connected);
});
connectStateEvents(refresh.schedule);
renderAppBar();
showDestination();
setupRailResize();
startVersionPolling();
refresh.full();
