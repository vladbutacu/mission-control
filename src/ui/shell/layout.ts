import { backlogCounts } from "./backlog-counts.js";
import { openSam, syncSamRail } from "./sam-rail.js";
import { missionControlLogo } from "@ui/shared/brand.js";
import { $, escapeHtml } from "@ui/shell/dom.js";
import { icon } from "@ui/shell/icons.js";
import { ui, type ViewName } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { countTaskBuckets, type TaskFilter } from "@ui/features/tasks/filters.js";
import { attentionQueue, runningTasks } from "@ui/features/home/selectors.js";
import { startToolConditions } from "@ui/features/home/tool-conditions.js";
import { bindStatusPills, updateStatusPills } from "@ui/shell/status-pills.js";
import { taskIsComplete, uiLegacyStatus } from "@ui/app/task-status.js";
import type { HarnessTask } from "@ui/app/types.js";
import { renderUpdatePill } from "@ui/shell/update-pill.js";

let eventsConnected = true;
const PROJECT_COLLAPSE_KEY = "harness:rail:collapsed-projects";
const PROJECT_EXPAND_KEY = "harness:rail:expanded-projects";
const RAIL_TICKET_LIMIT = 4;

export function updateConnectionStatus(connected: boolean): void {
  eventsConnected = connected;
  const indicator = $("#connectionStatus");
  if (indicator) indicator.classList.toggle("is-visible", !connected);
}

/** Redraw the top-bar chips and rail counts in place, without rebuilding chrome DOM. */
export function updateChromeCounts(): void {
  const data = ui.data;
  if (!data) return;
  updateStatusPills();
  updateRailCounts(data);
}

function railTip(label: string, count?: number | null): string {
  return count !== undefined && count !== null ? `${label} (${count})` : label;
}

function updateRailCounts(data: NonNullable<typeof ui.data>): void {
  const counts = countTaskBuckets(data.tasks);

  $("#appRail")?.querySelectorAll<HTMLElement>(".rail-link").forEach((link) => {
    const filter = link.dataset["filter"];
    if (!filter || !(filter in counts)) return;
    const count = counts[filter as keyof typeof counts];
    const badge = link.querySelector(".count");
    if (badge) badge.textContent = String(count);
    const label = link.querySelector(".label")?.textContent?.trim();
    if (label) {
      const tip = railTip(label, count);
      link.dataset["tip"] = tip;
      link.setAttribute("aria-label", tip);
    }
  });
}

export function renderAppBar(): void {
  const bar = $("#appBar");
  if (!bar) return;

  bar.innerHTML = `
    <button class="brand brand-btn" id="brandHome" type="button" title="Mission Control — Home" aria-label="Mission Control, Home">
      <img class="brand-mark" src="${missionControlLogo}" alt="" width="26" height="26" />
      <span class="brand-wordmark">Mission Control</span>
    </button>
    <div class="app-bar-spacer"></div>
    <button class="palette-trigger" id="paletteTrigger" title="Open command palette" aria-label="Search">
      ${icon("search", 14)}
      <span>Search…</span>
      <kbd>⌘K</kbd>
    </button>
    <div class="status-pills-wrap">
      <div class="status-pills"></div>
      <div id="runningMenuHost"></div>
    </div>
    <span class="connection-status${eventsConnected ? "" : " is-visible"}" id="connectionStatus">
      ${icon("refresh", 12)}
      Reconnecting…
    </span>
  `;

  $("#brandHome")?.addEventListener("click", () => navigate("home"));
  $("#paletteTrigger")?.addEventListener("click", () => {
    document.dispatchEvent(new CustomEvent("harness:open-palette"));
  });
  bindStatusPills();
  startToolConditions();

  renderUpdatePill();
}

interface RailItem {
  view: ViewName;
  label: string;
  iconName: string;
  count?: number;
  tone?: "warn" | "active";
  filter?: string;
}

let previousRail = "";

function focusKey(button: HTMLElement): string {
  const { tip: _tip, ...attributes } = button.dataset;
  return JSON.stringify(attributes);
}

export function renderRail(): void {
  const rail = $("#appRail");
  if (!rail) return;

  const taskItems: RailItem[] = [
    { view: "home", label: "Home", iconName: "home" },
    { view: "metrics", label: "Metrics", iconName: "activity" }
  ];

  if (ui.assistantEnabled || ui.view === "assistant") taskItems.push({ view: "assistant", label: "Assistant", iconName: "reply" });

  const settingsItem: RailItem = { view: "settings", label: "Settings", iconName: "settings" };

  const divider = '<div class="sam-divider" aria-hidden="true"></div>';
  const header = taskItems.map(item => (item.view === "assistant" ? divider : "") + railItemHtml(item)).join("");
  const markup = `
    ${taskItems.some(item => item.view === "assistant") ? divider : ""}
    ${projectRailHtml()}
    <div class="rail-spacer"></div>
    <div class="rail-section rail-section-footer">
      ${railItemHtml(settingsItem)}
    </div>
  `;

  if (previousRail !== header + markup || !rail.firstElementChild) {
    const focused = document.activeElement;
    const key = focused instanceof HTMLElement && rail.contains(focused) ? focusKey(focused) : null;
    previousRail = header + markup;
    if (!rail.firstElementChild) rail.innerHTML = '<div class="rail-section"></div><div class="rail-rest"></div>';
    rail.firstElementChild!.innerHTML = header;
    rail.lastElementChild!.innerHTML = markup;
    bindRail(rail);
    if (key) {
      const match = Array.from(rail.querySelectorAll("button")).find(button => focusKey(button) === key);
      match?.focus({ preventScroll: true });
    }
  }

  const target = ui.view === "task" ? "home" : ui.view;
  rail.querySelectorAll<HTMLElement>(".rail-link").forEach(link => {
    link.classList.toggle("active", link.dataset["view"] === target &&
      (target === "project" ? link.dataset["projectId"] === ui.taskId && (link.dataset["projectTab"] === "backlog") === (ui.projectTab === "backlog") : !link.dataset["filter"]));
  });
  syncSamRail(rail);
}

function bindRail(rail: HTMLElement): void {
  rail.querySelectorAll<HTMLElement>(".rail-link").forEach((link) => {
    link.addEventListener("click", () => {
      const view = link.dataset["view"] as ViewName;
      if (view === "assistant" && ui.viewerOrigin && new URLSearchParams(window.location.search).get("simulation") !== "1") return openSam("today");
      const filter = link.dataset["filter"] as TaskFilter | undefined;
      if (view === "tasks" && filter) {
        navigate("tasks", null, { filter });
        return;
      }
      const projectId = link.dataset["projectId"];
      const projectTab = link.dataset["projectTab"];
      navigate(view, projectId ?? null, projectTab === "backlog" ? { projectTab: "backlog" } : undefined);
    });
  });

  rail.querySelector<HTMLElement>("[data-new-project]")?.addEventListener("click", (event) => {
    event.stopPropagation();
    document.dispatchEvent(new CustomEvent("harness:new-project"));
  });

  rail.querySelectorAll<HTMLButtonElement>("[data-edit-project-id]").forEach((button) => {
    button.addEventListener("click", () => {
      button.focus();
      document.dispatchEvent(new CustomEvent("harness:edit-project", { detail: { projectId: button.dataset["editProjectId"] } }));
    });
  });

  rail.querySelector<HTMLElement>("[data-collapse-all-projects]")?.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleAllProjectsCollapse();
  });

  rail.querySelectorAll<HTMLElement>("[data-collapse-project-id]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const projectId = button.dataset["collapseProjectId"];
      if (projectId) toggleProjectCollapse(projectId);
    });
  });

  rail.querySelectorAll<HTMLElement>("[data-expand-project-id]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const projectId = button.dataset["expandProjectId"];
      if (projectId) toggleProjectExpand(projectId);
    });
  });

  rail.querySelectorAll<HTMLElement>(".rail-project-ticket").forEach((button) => {
    button.addEventListener("click", () => {
      const taskId = button.dataset["taskId"];
      if (taskId) {
        navigate("task", taskId);
        return;
      }
      const projectId = button.dataset["projectId"];
      if (projectId) navigate("project", projectId);
    });
  });

}

function projectRailHtml(): string {
  const projects = ui.data?.projects ?? [];
  const backlog = backlogCounts();
  const unassignedLabel = backlog?.partial ? "Unassigned · partial"
    : backlog ? `Unassigned ${backlog.unassigned}` : "Unassigned";
  const tasks = ui.data?.tasks ?? [];
  const collapsed = readCollapsedProjects();
  const expanded = readExpandedProjects();
  const allCollapsed = projects.length > 0 && projects.every((project) => collapsed.has(project.id));
  const rows = projects.map((project) => {
    const scoped = tasks.filter((task) => task.projectId === project.id);
    const open = scoped
      .filter((task) => !taskIsComplete(task))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const isCollapsed = collapsed.has(project.id);
    const backlogLabel = backlog?.partial ? "Backlog · partial"
      : backlog ? `Backlog ${backlog.projects[project.id] ?? 0}` : "Backlog";
    const isExpanded = expanded.has(project.id);
    const visible = isExpanded ? open : open.slice(0, RAIL_TICKET_LIMIT);
    const overflow = Math.max(open.length - visible.length, 0);
    return `
      <div class="rail-project${isCollapsed ? " collapsed" : ""}">
        <div class="rail-project-head">
          <button class="rail-project-toggle" data-collapse-project-id="${escapeHtml(project.id)}" type="button" title="${isCollapsed ? "Expand project" : "Collapse project"}">
            ${icon(isCollapsed ? "chevron-right" : "chevron-down", 14)}
          </button>
          <button class="rail-link rail-project-link" data-view="project" data-project-id="${escapeHtml(project.id)}" type="button" data-tip="${escapeHtml(railTip(project.name, open.length || null))}" aria-label="${escapeHtml(railTip(project.name, open.length || null))}">
            ${icon("folder", 16)}
            <span class="label">${escapeHtml(project.name)}</span>
          </button>
          <button class="rail-project-edit" data-edit-project-id="${escapeHtml(project.id)}" type="button"
            title="Edit project" aria-label="Edit project ${escapeHtml(project.name)}" aria-haspopup="dialog">
            ${icon("edit", 14)}
          </button>
        </div>
        <div class="rail-project-status rail-project-counts">
          <button class="rail-link" data-view="project" data-project-id="${escapeHtml(project.id)}" data-project-tab="backlog"
            aria-label="${escapeHtml(project.name)} ${backlogLabel}" type="button">${backlogLabel}</button>
          <span>${ui.tasksReady ? `Open tickets ${open.length}` : "Loading tickets…"}</span>
        </div>
        ${projectStatusHtml(scoped, project.id)}
        <div class="rail-project-tickets">
          ${visible.map(projectTicketHtml).join("")}
          ${railExpandToggleHtml(project.id, overflow, isExpanded, open.length)}
        </div>
      </div>
    `;
  });
  const collapseAllLabel = allCollapsed ? "Expand all" : "Collapse all";
  const collapseAllIcon = allCollapsed ? "chevron-down" : "chevron-up";
  return `
    <div class="rail-heading rail-heading-row">
      <span>Projects</span>
      <div class="rail-heading-actions">
        ${
          projects.length
            ? `<button class="rail-heading-action" data-collapse-all-projects type="button" title="${collapseAllLabel}" aria-label="${collapseAllLabel}">
          ${icon(collapseAllIcon, 14)}
        </button>`
            : ""
        }
        <button class="rail-heading-action" data-new-project type="button" title="Add project" aria-label="Add project" aria-haspopup="dialog">
          ${icon("plus", 14)}
        </button>
      </div>
    </div>
    <div class="rail-section rail-projects">
      <button class="rail-link" data-view="project" data-project-id="~unassigned" data-project-tab="backlog" type="button"
        data-tip="${unassignedLabel}" aria-label="${unassignedLabel}">
        ${icon("inbox", 16)}<span class="label">Unassigned</span>${backlog ? `<span class="count">${backlog.partial ? "partial" : backlog.unassigned}</span>` : ""}
      </button>
      ${
        rows.length
          ? rows.join("")
          : `<span class="rail-project-empty rail-projects-empty">No projects yet.</span>`
      }
    </div>
  `;
}

function railExpandToggleHtml(
  projectId: string,
  overflow: number,
  isExpanded: boolean,
  openCount: number
): string {
  if (!isExpanded && overflow > 0) {
    return `<button class="rail-project-ticket rail-project-more" data-expand-project-id="${escapeHtml(projectId)}" type="button">+${overflow} more</button>`;
  }
  if (isExpanded && openCount > RAIL_TICKET_LIMIT) {
    return `<button class="rail-project-ticket rail-project-more" data-expand-project-id="${escapeHtml(projectId)}" type="button">Show less</button>`;
  }
  return "";
}

/** Two numbers per project, counted the same way as the top bar: what needs you, and what runs. */
function projectStatusHtml(tasks: HarnessTask[], projectId: string): string {
  const reviews = ui.data?.jobReviews?.filter(review => review.projectId === projectId);
  const { total: need, sections } = attentionQueue(tasks, reviews);
  const running = runningTasks(tasks, sections).length;
  const entries = [
    { label: "need you", count: need, tone: "need" },
    { label: "running", count: running, tone: "running" }
  ].filter((entry) => entry.count > 0);

  if (!entries.length) return "";
  return `
    <div class="rail-project-status">
      ${entries.map((entry) => `<span data-tone="${entry.tone}">${entry.count} ${entry.label}</span>`).join("")}
    </div>
  `;
}

function projectTicketHtml(task: HarnessTask): string {
  const status = uiLegacyStatus(task);
  return `
    <button class="rail-project-ticket" data-view="task" data-task-id="${escapeHtml(task.id)}" type="button" title="${escapeHtml(task.title)}">
      <span class="rail-project-ticket-status" data-status="${escapeHtml(status)}"></span>
      <span class="rail-project-ticket-title">${escapeHtml(task.title)}</span>
    </button>
  `;
}

function readCollapsedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(PROJECT_COLLAPSE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []);
  } catch {
    return new Set();
  }
}

function writeCollapsedProjects(collapsed: Set<string>): void {
  localStorage.setItem(PROJECT_COLLAPSE_KEY, JSON.stringify([...collapsed]));
}

function toggleProjectCollapse(projectId: string): void {
  const collapsed = readCollapsedProjects();
  if (collapsed.has(projectId)) {
    collapsed.delete(projectId);
  } else {
    collapsed.add(projectId);
  }
  writeCollapsedProjects(collapsed);
  renderRail();
}

function toggleAllProjectsCollapse(): void {
  const projects = ui.data?.projects ?? [];
  if (!projects.length) return;
  const collapsed = readCollapsedProjects();
  const allCollapsed = projects.every((project) => collapsed.has(project.id));
  if (allCollapsed) {
    writeCollapsedProjects(new Set());
  } else {
    writeCollapsedProjects(new Set(projects.map((project) => project.id)));
    writeExpandedProjects(new Set());
  }
  renderRail();
}

function readExpandedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(PROJECT_EXPAND_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []);
  } catch {
    return new Set();
  }
}

function writeExpandedProjects(expanded: Set<string>): void {
  localStorage.setItem(PROJECT_EXPAND_KEY, JSON.stringify([...expanded]));
}

function toggleProjectExpand(projectId: string): void {
  const expanded = readExpandedProjects();
  if (expanded.has(projectId)) {
    expanded.delete(projectId);
  } else {
    expanded.add(projectId);
  }
  writeExpandedProjects(expanded);
  renderRail();
}

function railItemHtml(item: RailItem): string {
  const tip = railTip(item.label, item.count);
  const count =
    item.count !== undefined && item.count !== null
      ? `<span class="count" ${item.tone ? `data-tone="${item.tone}"` : ""}>${item.count}</span>`
      : "";
  return `
    <button class="rail-link" data-view="${item.view}"${item.filter ? ` data-filter="${item.filter}"` : ""} type="button" data-tip="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">
      ${icon(item.iconName, 14)}
      <span class="label">${item.label}</span>
      ${count}
    </button>
  `;
}
