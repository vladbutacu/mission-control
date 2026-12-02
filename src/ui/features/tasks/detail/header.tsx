import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { navigate } from "@ui/app/router.js";
import { ui, workflowForTask } from "@ui/app/state.js";
import { taskExecution, taskPmStatus } from "@ui/app/task-status.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { confirmDeleteTickets } from "../delete-tickets.js";
import { toast } from "@ui/overlays/toast.js";
import { DetailPrimaryActionButton, getPrimaryAction } from "@ui/shared/components/task-actions.js";
import { WorktreeHandoffMenu } from "./worktree-handoff.js";
import type { HarnessTask, PmStatus } from "@ui/app/types.js";

function pmStatusLabel(status: PmStatus): string {
  switch (status) {
    case "backlog":
      return "Backlog";
    case "in_progress":
      return "In Progress";
    case "in_review":
      return "In Review";
    case "done":
      return "Done";
    default:
      return status;
  }
}

function pmStatusSwatch(status: PmStatus): string {
  switch (status) {
    case "backlog":
      return "sw-backlog";
    case "in_progress":
      return "sw-progress";
    case "in_review":
      return "sw-review";
    case "done":
      return "sw-done";
    default:
      return "sw-progress";
  }
}

function execLabel(task: HarnessTask): string {
  const execution = taskExecution(task);
  const run = task.workflowRun;
  const parallel = run?.activeStepIds?.length ?? (run ? 1 : 0);
  if (execution === "running" && parallel > 1) {
    return `Running · ${parallel} parallel jobs`;
  }
  if (execution === "running") return "Running";
  if (execution === "blocked") return "Blocked";
  if (execution === "paused") return "Paused";
  return "Idle";
}

const OPERATOR_ACTIONS: Array<{ value: "backlog" | "cancelled"; label: string; hint: string }> = [
  { value: "backlog", label: "Move to Backlog", hint: "Park this ticket — the pipeline won't move it back" },
  { value: "cancelled", label: "Cancel ticket", hint: "Abandon as won't-fix / duplicate" }
];

export function TaskTicketHeader({ task }: { task: HarnessTask }) {
  const workflow = workflowForTask(task);
  const derivedPm = workflow ? taskPmStatus(task) : "in_progress";
  const override = task.statusOverride?.value;
  const effective = derivedPm;
  const statusNote = override
    ? "Status set manually by operator (override)"
    : "Status auto-derived from workflow · click to override";

  const [deleting, setDeleting] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const primaryAction = getPrimaryAction(task);

  useEffect(() => {
    function onDocClick(event: MouseEvent): void {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    }
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  }, []);

  async function runOperatorAction(value: "backlog" | "cancelled"): Promise<void> {
    try {
      if (value === "cancelled") {
        await api(`/api/tasks/${task.id}/cancel`, { method: "POST" });
      } else {
        await api(`/api/tasks/${task.id}/pm-status`, {
          method: "POST",
          body: JSON.stringify({ value })
        });
      }
      requestRefresh();
    } catch (err) {
      toast((err as Error).message);
    }
  }

  async function deleteTicket(): Promise<void> {
    setDeleting(true);
    try {
      const removed = await confirmDeleteTickets([task]);
      if (removed.length && ui.view === "task" && ui.taskId === task.id) {
        if (task.projectId) navigate("project", task.projectId);
        else navigate("tasks");
      }
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div class="ticket-head" id="taskDetailHeader">
      <div class="ticket-head-main">
        <div class="ticket-head-identity">
          <h1 class="ticket-title">{task.title}</h1>
          <span class="ticket-id">
            {task.id.slice(0, 8).toUpperCase()} · {workflow?.name ?? "workflow"}
          </span>
        </div>
        <div class="ticket-head-actions">
          <div class="statuswrap" ref={menuRef}>
            <button
              class={`status-badge status-badge-btn${menuOpen ? " open" : ""}`}
              type="button"
              title={statusNote}
              aria-label="Operator actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={(event) => {
                event.stopPropagation();
                setMenuOpen((open) => !open);
              }}
            >
              <span class={`swatch ${pmStatusSwatch(effective)}`} />
              <span class="lbl">{pmStatusLabel(effective)}</span>
            </button>
            <div class={`status-menu${menuOpen ? " open" : ""}`} role="menu">
              <div class="status-menu-title">Operator actions</div>
              {OPERATOR_ACTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  class="status-opt"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    void runOperatorAction(opt.value);
                  }}
                >
                  <span class={`swatch ${opt.value === "cancelled" ? "sw-cancel" : "sw-backlog"}`} />
                  <span class="status-opt-body">
                    <span class="status-opt-label">{opt.label}</span>
                    <small>{opt.hint}</small>
                  </span>
                </button>
              ))}
              <button
                type="button"
                role="menuitem"
                class="status-opt"
                disabled={deleting}
                onClick={() => {
                  setMenuOpen(false);
                  void deleteTicket();
                }}
              >
                <span class="swatch sw-cancel" />
                <span class="status-opt-label">Delete ticket</span>
              </button>
            </div>
          </div>

          <span class="exec-badge" data-exec={taskExecution(task)}>
            <span class="dot" />
            {execLabel(task)}
          </span>

          {task.resolution ? (
            <span class="resolution-pill">Resolution · {task.resolution.replace(/_/g, " ")}</span>
          ) : null}

          {primaryAction ? <DetailPrimaryActionButton spec={primaryAction} /> : null}

          <WorktreeHandoffMenu task={task} />
        </div>
      </div>
    </div>
  );
}
