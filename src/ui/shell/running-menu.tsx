import { render } from "preact";
import { useEffect, useRef } from "preact/hooks";

import { relativeTime, ui } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { runningTasks } from "@ui/features/home/selectors.js";
import { $ } from "@ui/shell/dom.js";
import { icon } from "@ui/shell/icons.js";
import type { HarnessTask } from "@ui/app/types.js";

/** Opens from the top-bar chip, or from the "N running" link on an empty Home. */
export const RUNNING_MENU_EVENT = "harness:toggle-running";

let open = false;
let returnFocus: HTMLElement | null = null;

export function isRunningMenuOpen(): boolean {
  return open;
}

function stepName(task: HarnessTask): string {
  const id = task.workflowRun?.currentStepId;
  return id ? id.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : "";
}

function RunningMenu({ tasks, onClose }: { tasks: HarnessTask[]; onClose: () => void }) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  const projects = ui.data?.projects ?? [];
  return (
    <div
      class="running-menu"
      role="dialog"
      aria-label="Running"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <h3>
        <span dangerouslySetInnerHTML={{ __html: icon("spinner", 14, "icon spin") }} />
        Running
      </h3>
      {tasks.map((task, index) => {
        const project = projects.find((entry) => entry.id === task.projectId)?.name;
        const detail = [project, stepName(task)].filter(Boolean).join(" · ");
        return (
          <button
            key={task.id}
            {...(index === 0 ? { ref: first } : {})}
            type="button"
            class="running-row"
            onClick={() => {
              closeMenu(false);
              navigate("task", task.id);
            }}
          >
            <span class="running-row-main">
              <b>{task.title}</b>
              {detail ? <small>{detail}</small> : null}
            </span>
            <span class="running-row-age">{relativeTime(task.updatedAt)}</span>
          </button>
        );
      })}
    </div>
  );
}

function host(): HTMLElement | null {
  return $("#runningMenuHost");
}

function closeMenu(restoreFocus = true): void {
  if (!open) return;
  open = false;
  const target = returnFocus;
  returnFocus = null;
  updateRunningMenu();
  document.getElementById("runningChip")?.setAttribute("aria-expanded", "false");
  if (restoreFocus) (target?.isConnected ? target : document.getElementById("runningChip"))?.focus();
}

/** Redraws the open list from current state, or empties the host when closed. */
export function updateRunningMenu(): void {
  const el = host();
  if (!el) return;
  const tasks = runningTasks(ui.data?.tasks ?? []);
  if (open && tasks.length === 0) open = false;
  render(open ? <RunningMenu tasks={tasks} onClose={() => closeMenu()} /> : null, el);
}

export function toggleRunningMenu(): void {
  if (open) {
    closeMenu();
    return;
  }
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  open = true;
  document.getElementById("runningChip")?.setAttribute("aria-expanded", "true");
  updateRunningMenu();
}

document.addEventListener(RUNNING_MENU_EVENT, () => toggleRunningMenu());
document.addEventListener("click", (event) => {
  if (!open) return;
  const target = event.target as Element;
  if (target.closest(".running-menu, #runningChip, [data-opens-running]")) return;
  closeMenu(false);
});
