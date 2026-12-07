import { effectiveTaskEffort, relativeTime, workflowForTask } from "@ui/app/state.js";
import { RequestProperty } from "./ticket-properties.js";
import { AttachmentChips } from "@ui/shared/components/attachments.js";
import type { HarnessTask } from "@ui/app/types.js";

function repoName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

/** Read-only ticket facts, shown in the Details sheet. The current step and resolution live elsewhere (stepper, header). */
export function TicketFacts({ task }: { task: HarnessTask }) {
  const workflow = workflowForTask(task);
  const targets = task.targets?.map((t) => t.path).join(", ");
  const effort = effectiveTaskEffort(task);

  return (
    <section class="tk-facts" aria-labelledby={`tk-facts-${task.id}`}>
      <h3 class="tk-h" id={`tk-facts-${task.id}`}>Ticket</h3>
      <dl class="tk-dl">
        <dt>Workflow</dt>
        <dd>{workflow?.name ?? task.workflowRun?.workflowId ?? "—"}</dd>
        <dt>Created</dt>
        <dd>{relativeTime(task.createdAt)}</dd>
        {task.repoPath ? (
          <>
            <dt>Repository</dt>
            <dd>{repoName(task.repoPath)}<span class="tk-sub mono">{task.repoPath}</span></dd>
          </>
        ) : null}
        <RequestProperty task={task} />
        {task.branch ? (
          <>
            <dt>Branch</dt>
            <dd class="mono">{task.branch}</dd>
          </>
        ) : null}
        {targets ? (
          <>
            <dt>Targets</dt>
            <dd class="mono">{targets}</dd>
          </>
        ) : null}
        <dt>Default effort</dt>
        <dd>{effort ?? "—"}</dd>
        {task.attachments?.length ? (
          <>
            <dt>Attachments</dt>
            <dd><AttachmentChips attachments={task.attachments} /></dd>
          </>
        ) : null}
      </dl>
    </section>
  );
}
