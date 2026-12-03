import { useEffect, useState } from "preact/hooks";

import { api } from "@ui/data/api.js";
import type { AttentionKind } from "@ui/shared/attention.js";
import type { OperationalHistoryEvent, OperationalHistoryPage } from "../../../../../../core/tasks/history.ts";

const REVIEW_ACTIONS = new Set(["review_requested", "plan_approved", "plan_changes_requested"]);

/** Review events of one ticket, newest first. Other history stays on the System page. */
export function reviewEvents(entries: OperationalHistoryEvent[]): OperationalHistoryEvent[] {
  return entries
    .filter((entry) => REVIEW_ACTIONS.has(entry.action))
    .sort((a, b) => Date.parse(b.eventTime) - Date.parse(a.eventTime));
}

/** Plans are violet "plan", deliverables and pull requests violet "review": the same kinds as the Home groups. */
export function reviewKind(entry: OperationalHistoryEvent): AttentionKind {
  const kind = (entry as { kind?: string }).kind;
  return kind === "artifact" || kind === "forge" ? "review" : "plan";
}

/** Version numbers are internal; the list says "Plan needs review", not "Plan v2 needs review". */
export function reviewText(summary: string): string {
  return summary.replace(/\s+v\d+\b/gi, "");
}

function stamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function ReviewsList({ taskId }: { taskId: string }) {
  const [entries, setEntries] = useState<OperationalHistoryEvent[] | null>(null);

  useEffect(() => {
    let active = true;
    setEntries(null);
    api<OperationalHistoryPage>(`/api/tasks/${encodeURIComponent(taskId)}/history?pageSize=100`)
      .then((page) => {
        if (active) setEntries(reviewEvents(page?.entries ?? []));
      })
      .catch(() => {
        if (active) setEntries([]);
      });
    return () => {
      active = false;
    };
  }, [taskId]);

  if (!entries?.length) return null;
  return (
    <section class="wf-reviews" aria-labelledby="wf-reviews-h">
      <h3 class="tk-h" id="wf-reviews-h">Reviews</h3>
      <ul class="wf-milestones">
        {entries.map((entry) => (
          <li class="wf-milestone" key={entry.id} data-attn={reviewKind(entry)}>
            <span class="wf-milestone-dot" aria-hidden="true" />
            <span class="wf-milestone-title">{reviewText(entry.summary)}</span>
            <span class="wf-milestone-time">{stamp(entry.eventTime)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
