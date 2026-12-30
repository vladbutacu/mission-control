import { isTicketPane, openTicketPanes } from "./ticket-panes.js";
import { BudgetDialog } from "./budget-dialog.js";
import { TaskRevision } from "@ui/shared/components/revision-panel.js";
import { LinkedIssueDetails } from "./linked-issue.js";
import { ClickUpProgressReview } from "./clickup-progress-review.js";
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { ui, workflowForTask } from "@ui/app/state.js";
import { canOpenWorktree, isMergePending, taskPmStatus } from "@ui/app/task-status.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { confirm } from "@ui/overlays/confirm.js";
import { confirmDeleteTickets } from "../delete-tickets.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import { ticketLink } from "@ui/shared/ticket-link.js";
import { MergeRequestChip } from "@ui/shared/components/task-chips.js";
import { ATTENTION_ICON } from "@ui/shared/attention.js";
import { icon } from "@ui/shell/icons.js";
import type { EditorOption, HarnessTask, PmStatus } from "@ui/app/types.js";
import type { RoutingDecisionView } from "../../../../core/runs/routing-decision.ts";

import { TicketSignalBand } from "./signal.js";
import type { TicketSignal } from "./signal-state.js";

export function pmStatusLabel(status: PmStatus): string {
  switch (status) {
    case "backlog":
      return "Backlog";
    case "in_review":
      return "In review";
    case "done":
      return "Done";
    default:
      return "In progress";
  }
}

/** Ticket-level actions: worktree hand-off, then the destructive ones below a rule. */
function TicketMenu({ task }: { task: HarnessTask }) {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const cancelLabel = task.comparisonFingerprint ? "Reject proposal" : "Cancel ticket";
  const editors = canOpenWorktree(task) ? ui.data?.editors ?? [] : [];

  useEffect(() => {
    function onDocClick(event: MouseEvent): void {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  }, []);

  async function openIn(editor: EditorOption): Promise<void> {
    setOpen(false);
    try {
      await api(`/api/tasks/${task.id}/open-in-editor`, { method: "POST", body: JSON.stringify({ editor: editor.id }) });
      toast(`Opening worktree in ${editor.label}`);
    } catch (err) {
      errorToast((err as Error).message);
    }
  }

  async function moveToBacklog(): Promise<void> {
    setOpen(false);
    try {
      await api(`/api/tasks/${task.id}/pm-status`, { method: "POST", body: JSON.stringify({ value: "backlog" }) });
      requestRefresh();
    } catch (err) {
      errorToast((err as Error).message);
    }
  }

  async function cancelTicket(): Promise<void> {
    setOpen(false);
    const ok = await confirm({
      title: task.comparisonFingerprint ? "Reject this proposal?" : "Cancel this ticket?",
      message: task.comparisonFingerprint ? "Close this comparison and keep the current workflow." : "The ticket is closed as won't-fix. You can requeue it later.",
      confirmLabel: cancelLabel,
      tone: "danger"
    });
    if (!ok) return;
    try {
      await api(`/api/tasks/${task.id}/cancel`, { method: "POST" });
      requestRefresh();
    } catch (err) {
      errorToast((err as Error).message);
    }
  }

  async function deleteTicket(): Promise<void> {
    setOpen(false);
    setDeleting(true);
    try {
      const removed = await confirmDeleteTickets([task]);
      if (removed.length && ui.view === "task" && ui.taskId === task.id) {
        // Loaded on demand: the router binds window listeners at import time.
        const { navigate } = await import("@ui/app/router.js");
        if (task.projectId) navigate("project", task.projectId);
        else navigate("tasks");
      }
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div class="tk-menu" ref={ref}>
      {budgetOpen && <BudgetDialog task={task} close={() => setBudgetOpen(false)} />}
      <button class="btn btn-ghost btn-sm" type="button" aria-label="Ticket actions" aria-haspopup="menu"
        aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        ⋯
      </button>
      {open ? (
        <div class="tk-menu-pop" role="menu">
          {editors.map((editor) => (
            <button key={editor.id} type="button" role="menuitem" class="tk-menu-item" onClick={() => void openIn(editor)}>
              {`Open worktree in ${editor.label}`}
            </button>
          ))}
          {editors.length ? <hr /> : null}
          {(!task.runId && !task.turnCount || task.executionBudget && task.blockedReason) &&
            <button type="button" role="menuitem" class="tk-menu-item" onClick={() => { setOpen(false); setBudgetOpen(true); }}>
              {task.executionBudget ? "Edit execution budget…" : "Set execution budget…"}
            </button>}
          <button type="button" role="menuitem" class="tk-menu-item" onClick={() => void moveToBacklog()}>Move to Backlog</button>
          {task.resolution ? null : (
            <button type="button" role="menuitem" class="tk-menu-item is-danger" onClick={() => void cancelTicket()}>{cancelLabel}…</button>
          )}
          <button type="button" role="menuitem" class="tk-menu-item is-danger" disabled={deleting} onClick={() => void deleteTicket()}>
            Delete ticket…
          </button>
        </div>
      ) : null}
    </div>
  );
}

function TicketSource({ task }: { task: HarnessTask }) {
  const upstream = task.upstream;
  const link = upstream ? ticketLink(upstream.provider, upstream.url)
    : task.links?.length === 1 ? ticketLink(task.source, task.links[0]!.url) : null;
  if (!link) return null;
  return (
    <>
      <a class="chip" href={link.url} target="_blank" rel="noopener noreferrer">{link.label}</a>
      {upstream?.error ? <span role="status">Source sync failed: {upstream.error}</span>
        : upstream?.closedAt ? <span>Closed upstream</span>
        : upstream && task.resolution === "completed" && !isMergePending(task) ? <span>Upstream closure pending</span> : null}
    </>
  );
}

export function TicketHeader({
  task,
  signal,
  routing,
  onOpenDetails
}: {
  task: HarnessTask;
  signal: TicketSignal;
  routing: RoutingDecisionView | null;
  onOpenDetails?: () => void;
}) {
  const workflow = workflowForTask(task);
  const pm = workflow ? taskPmStatus(task) : "in_progress";
  const failed = signal.mode === "failed";
  return (
    <header class="tk-head" id="taskDetailHeader">
      <div class="tk-head-row">
        <div class="tk-head-id">
          <h1 class="tk-title">{task.title}</h1>
          <div class="tk-meta">
            <span class="mono">{task.id.slice(0, 8).toUpperCase()}</span>
            <span>{workflow?.name ?? "workflow"}</span>
            {isTicketPane() && <span>{ui.data?.projects?.find(project => project.id === task.projectId)?.name ?? "No project"}</span>}
            {isTicketPane() && task.workflowRun?.currentStepId && <span>Step: {task.workflowRun.currentStepId}</span>}
            {isTicketPane() && task.runId && <span>Run: {task.runId.slice(0, 8)}</span>}
            <TicketSource task={task} />
            {task.mergeRequest ? <MergeRequestChip mergeRequest={task.mergeRequest} /> : null}
          </div>
        </div>
        <div class="tk-head-acts">
          {failed ? (
            // A stopped step outranks the board column: the chip agrees with the red state line.
            <span class="tk-pm is-failed" data-attn="blocked" title="The current step stopped">
              <span class="icon-slot" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon(ATTENTION_ICON.blocked, 12) }} />
              Failed
            </span>
          ) : (
            <span class={`tk-pm is-${pm}`} title={task.statusOverride ? "Status set by an operator" : "Status from the workflow"}>
              <i aria-hidden="true" />{pmStatusLabel(pm)}
            </span>
          )}
          {!isTicketPane() && <button class="btn btn-sm" type="button" onClick={() => openTicketPanes(task.id)}>Compare tickets</button>}
          {onOpenDetails ? (
            <button class="btn btn-sm" type="button" aria-haspopup="dialog" onClick={onOpenDetails}>
              Request and details
            </button>
          ) : null}
          <TicketMenu task={task} />
        </div>
      </div>
      {task.upstream && !task.upstream.closedAt && <>
        {task.upstream.provider === "clickup" && <ClickUpProgressReview key={task.id} taskId={task.id} />}
        <LinkedIssueDetails key={task.id} taskId={task.id} />
      </>}
      <TaskRevision task={task} />
      <TicketSignalBand task={task} signal={signal} routing={routing} />
    </header>
  );
}
