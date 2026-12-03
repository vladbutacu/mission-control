import { effectiveTaskEffort, relativeTime, workflowForTask } from "@ui/app/state.js";
import { renderMarkdown } from "@ui/shared/lib/markdown.js";
import { AttachmentChips } from "@ui/shared/components/attachments.js";
import type { HarnessTask } from "@ui/app/types.js";

import { TaskUsageReportPanel, type TaskUsageReportState } from "../../usage-report.js";

function repoName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

/** Read-only ticket facts. The current step and resolution live elsewhere (stepper, header). */
export function TicketFacts({
  task,
  usage,
  onRefreshUsage
}: {
  task: HarnessTask;
  usage: TaskUsageReportState;
  onRefreshUsage: () => void;
}) {
  const workflow = workflowForTask(task);
  const targets = task.targets?.map((t) => t.path).join(", ");
  const description = task.description?.trim() ?? "";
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
      {description ? (
        <div class="tk-desc message-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(description, "description") }} />
      ) : null}
      <details class="tk-adv">
        <summary>Reported usage <small>tokens per run</small></summary>
        <TaskUsageReportPanel state={usage} onRefresh={onRefreshUsage} />
      </details>
    </section>
  );
}
