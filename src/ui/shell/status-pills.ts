import { backlogCounts, importsUnavailable } from "./backlog-counts.js";
import { ui } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { attentionQueue, runningTasks } from "@ui/features/home/selectors.js";
import { warningsStale, openToolConditions, TOOL_CONDITIONS_EVENT } from "@ui/features/home/tool-conditions.js";
import { $ } from "@ui/shell/dom.js";
import { icon } from "@ui/shell/icons.js";
import { isRunningMenuOpen, toggleRunningMenu, updateRunningMenu } from "@ui/shell/running-menu.js";

/**
 * Top-bar chips: running work (opens the running list) and what needs you
 * (equals the Home queue). Icon and count stay on narrow screens, so the words
 * live in `.w` and in the accessible name.
 */
export function statusPillsHtml(): string {
  if (!ui.tasksReady) return '<span class="status-pill" role="status">Loading tasks…</span>';
  const tasks = ui.data?.tasks ?? [];
  const { total: need, sections } = attentionQueue(tasks, ui.data?.jobReviews, openToolConditions(), backlogCounts()?.groups);
  const running = runningTasks(tasks, sections).length;
  const spin = icon("spinner", 13, "icon spin");
  const runChip = running > 0
    ? `<button type="button" class="status-pill" id="runningChip" data-tone="running" aria-haspopup="dialog" aria-expanded="${isRunningMenuOpen()}" aria-label="${running} running. Show list">${spin}<span class="status-pill-count">${running}</span><span class="status-pill-label w">running</span></button>`
    : `<span class="status-pill" data-tone="running" role="status" aria-label="0 running">${icon("spinner", 13)}<span class="status-pill-count">0</span><span class="status-pill-label w">running</span></span>`;
  const needChip = need > 0
    ? `<button type="button" class="status-pill" id="needChip" data-tone="need" aria-label="${need} need you. Go to Home">${icon("inbox", 13)}<span class="status-pill-count">${need}</span><span class="status-pill-label w">need you</span></button>`
    : warningsStale() || importsUnavailable() || backlogCounts()?.partial ? '<span class="status-pill" role="status">Partial results</span>'
    : `<span class="status-pill" data-tone="clear" role="status" tabindex="-1">${icon("check", 13)}<span class="status-pill-label w">All clear</span></span>`;
  return runChip + needChip;
}

let lastHtml = "";

/** Redraw the chips only when they changed, so a focused chip keeps focus across state updates. */
export function updateStatusPills(): void {
  const host = $("#appBar")?.querySelector<HTMLElement>(".status-pills");
  if (!host) return;
  const html = statusPillsHtml();
  if (html !== lastHtml || host.innerHTML === "") {
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.id : "";
    host.innerHTML = html;
    lastHtml = html;
    if (focused === "needChip" && !host.querySelector("#needChip")) {
      host.querySelector<HTMLElement>('[data-tone="clear"]')?.focus({ preventScroll: true });
    } else if (focused) document.getElementById(focused)?.focus();
  }
  updateRunningMenu();
}

export function bindStatusPills(): void {
  const host = $("#appBar")?.querySelector<HTMLElement>(".status-pills");
  if (!host) return;
  lastHtml = "";
  updateStatusPills();
  host.addEventListener("click", (event) => {
    const chip = (event.target as Element).closest<HTMLElement>("button.status-pill");
    if (!chip) return;
    if (chip.id === "runningChip") toggleRunningMenu();
    else if (chip.id === "needChip") navigate("home");
  });
}

document.addEventListener(TOOL_CONDITIONS_EVENT, updateStatusPills);
