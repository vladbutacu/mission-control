import { splitIntakeRationale } from "@harness/core/intake/rationale.ts";
import { renderMarkdown } from "@ui/shared/lib/markdown.js";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import type { HarnessTask } from "@ui/app/types.js";

import { TaskUsageReportPanel, type TaskUsageReportState } from "../../usage-report.js";
import { TimelineList } from "./activity.js";
import { ReviewsList } from "./reviews.js";
import { TicketFacts } from "./ticket-facts.js";
import { ReviewTeamPanel } from "./review-team.js";

/**
 * Everything about the ticket that is not the plan, the conversation or the
 * live run: the request, why the workflow was chosen, facts, reviews, the
 * timeline and reported usage. Opens from the header; full screen on phones.
 */
export function DetailsSheet({
  task,
  open,
  usage,
  onRefreshUsage,
  onClose
}: {
  task: HarnessTask;
  open: boolean;
  usage: TaskUsageReportState;
  onRefreshUsage: () => void;
  onClose: () => void;
}) {
  const { request, rationale } = splitIntakeRationale(task.description ?? "");
  return (
    <EditDialog open={open} readOnly title="Request and details" onClose={onClose}>
      <div class="tk-details">
        {request ? (
          <section aria-labelledby="tk-d-request">
            <h3 class="tk-h" id="tk-d-request">Request</h3>
            <div class="tk-desc message-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(request, "description") }} />
          </section>
        ) : null}
        {rationale ? (
          <section aria-labelledby="tk-d-why">
            <h3 class="tk-h" id="tk-d-why">Why this workflow</h3>
            <p class="tk-desc">{rationale}</p>
          </section>
        ) : null}
        <TicketFacts task={task} />
        <ReviewTeamPanel key={task.id} task={task} />
        <ReviewsList taskId={task.id} />
        <section aria-labelledby="tk-d-timeline">
          <h3 class="tk-h" id="tk-d-timeline">Timeline</h3>
          <TimelineList task={task} />
        </section>
        <details class="tk-adv">
          <summary>Reported usage <small>tokens per run</small></summary>
          <TaskUsageReportPanel state={usage} onRefresh={onRefreshUsage} />
        </details>
      </div>
    </EditDialog>
  );
}
