import { useEffect, useState } from "preact/hooks";
import { liveness, relativeTime, ui } from "@ui/app/state.js";
import { taskIsProcessing, taskIsRunning } from "@ui/app/task-status.js";
import { subscribeRunEventStream } from "@ui/data/run-events.js";
import { icon } from "@ui/shell/icons.js";
import { planningOutcomeDisplay } from "@harness/core/workflows/planning-message.ts";
import { appendRunActivityEntry, summarizeReadCalls, type RunActivityEntry } from "@harness/core/runs/activity.ts";
import { projectToolActivity } from "../../../../../../shared/project-tool-names.ts";
import { capabilityTier, capabilityTierLabel } from "@harness/core/agents/config/capabilities.ts";
import type { RunEvent } from "@harness/core/runs/events.ts";
import type { HarnessTask } from "@ui/app/types.js";

/** Resolve the live-capability tier for a task's current agent. */
function agentTier(task: HarnessTask): "live" | "stream" | "batch" {
  const tool = ui.data?.agentConfig?.tools.find((entry) => entry.id === task.agent);
  if (!tool) return "batch";
  return capabilityTier(tool.cli);
}

function CapabilityBadge({ task }: { task: HarnessTask }) {
  const tier = agentTier(task);
  return (
    <span class={`wf-cap-badge is-${tier}`} title="Agent live-interaction capability">
      {capabilityTierLabel(tier)}
    </span>
  );
}

function activitySummary(text: string | undefined): string | null {
  if (!text) return null;
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > 110 ? `${collapsed.slice(0, 110)}...` : collapsed;
}

function charCount(text: string | undefined): string {
  const count = text?.length ?? 0;
  if (count < 1000) return `${count} chars`;
  return `${(count / 1000).toFixed(1)}k chars`;
}

/** Compact HH:MM stamp pinned to the right of each row; empty for bad dates. */
function activityTime(at: string | undefined): string {
  if (!at) return "";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** Fixed-width rail glyph per activity kind so every row aligns on the timeline. */
function activityGlyph(kind: RunActivityEntry["kind"]): string {
  switch (kind) {
    case "action":
      return "terminal";
    case "thinking":
      return "brain";
    case "message":
      return "bot";
    case "operator":
      return "user";
    case "error":
      return "alert-triangle";
    case "status":
      return "check";
    default:
      return "activity";
  }
}

function RunActivityRow({ entry, planning }: { entry: RunActivityEntry; planning: boolean }) {
  const outcome = planning && entry.kind === "message" && entry.text ? planningOutcomeDisplay(entry.text) : undefined;
  const body = outcome?.text ?? entry.text ?? entry.detail ?? entry.operation;
  const summary = activitySummary(outcome?.text ?? entry.text ?? entry.detail);
  const time = activityTime(entry.at);

  if (entry.calls) {
    const breakdown = summarizeReadCalls(entry.calls);
    return (
      <details class="wf-activity-row is-action wf-activity-group">
        <summary aria-label={`${breakdown}. Expand to inspect calls in order`}>
          <span class="wf-activity-glyph" dangerouslySetInnerHTML={{ __html: icon("terminal", 12) }} />
          <span class="wf-activity-head">
            <span class="wf-activity-chevron" dangerouslySetInnerHTML={{ __html: icon("chevron-right", 11) }} />
            <span class="wf-activity-title">{breakdown}</span>
          </span>
          {time ? <span class="wf-activity-time">{time}</span> : null}
        </summary>
        <ol class="wf-activity-calls" aria-label="Read-only calls in chronological order">
          {entry.calls.map((call) => (
            <li key={call.eventSeq}>
              <span class="wf-activity-call-name" title={call.tool}>
                {projectToolActivity(call.tool)?.title ?? call.tool ?? "Tool name unavailable"}
              </span>
              <span class="wf-activity-time">{activityTime(call.at)}</span>
            </li>
          ))}
        </ol>
      </details>
    );
  }

  return (
    <details class={`wf-activity-row is-${entry.kind}`}>
      <summary>
        <span class="wf-activity-glyph" dangerouslySetInnerHTML={{ __html: icon(activityGlyph(entry.kind), 12) }} />
        <span class="wf-activity-head">
          <span class="wf-activity-chevron" dangerouslySetInnerHTML={{ __html: icon("chevron-right", 11) }} />
          <span class="wf-activity-title">{entry.title}</span>
          {entry.kind === "thinking" ? <span class="wf-activity-count">{charCount(entry.text)}</span> : null}
          {summary ? <span class="wf-activity-summary">{summary}</span> : null}
        </span>
        {time ? <span class="wf-activity-time">{time}</span> : null}
      </summary>
      {body ? <pre class="wf-activity-body">{body}</pre> : null}
    </details>
  );
}

function RunActivityFeed({ runId, planning }: { runId: string; planning: boolean }) {
  const [entries, setEntries] = useState<RunActivityEntry[]>([]);

  useEffect(() => {
    setEntries([]);
    let frame = 0;
    let pending: RunEvent[] = [];
    const flush = (): void => {
      frame = 0;
      const batch = pending;
      pending = [];
      setEntries((prev) => batch.reduce<RunActivityEntry[]>(appendRunActivityEntry, prev));
    };
    const unsubscribe = subscribeRunEventStream(runId, 0, (event) => {
      pending.push(event);
      if (!frame) {
        frame = requestAnimationFrame(flush);
      }
    });
    return () => {
      unsubscribe();
      if (frame) cancelAnimationFrame(frame);
      pending = [];
    };
  }, [runId]);

  if (entries.length === 0) return null;

  return (
    <div class="wf-activity-feed tk-live-feed" tabIndex={0} role="region" aria-label="Live log">
      {entries.map((entry) => (
        <RunActivityRow planning={planning} entry={entry} key={entry.id} />
      ))}
    </div>
  );
}

export function timelineEntries(task: HarnessTask): Array<{ title: string; at?: string }> {
  const entries: Array<{ title: string; at?: string }> = [];

  if (task.approvedAt) {
    entries.push({ title: "Plan approved", at: task.approvedAt });
  }
  if (task.pushedAt) {
    entries.push({ title: "Changes pushed", at: task.pushedAt });
  }
  // `completedAt` also stamps the end of a failed or blocked turn, so only a completed resolution counts.
  if (task.completedAt && task.resolution === "completed") {
    entries.push({ title: "Workflow completed", at: task.completedAt });
  }
  if (task.resolution) {
    entries.push({
      title: `Resolution · ${task.resolution.replace(/_/g, " ")}`,
      at: task.updatedAt
    });
  }
  if (task.reviewState && task.reviewRounds && task.reviewRounds > 0) {
    entries.push({
      title: `Reviewer: ${task.reviewState.replace(/_/g, " ")}`,
      at: task.lastProgressAt ?? task.updatedAt
    });
  }

  const run = task.workflowRun;
  if (run) {
    if (run.activeStepIds && run.activeStepIds.length > 1) {
      entries.push({
        title: `Parallel jobs running · ${run.activeStepIds.map((id) => id.replace(/_/g, " ")).join(", ")}`,
        at: task.lastProgressAt ?? task.updatedAt
      });
    }
    for (const stepId of run.completedSteps) {
      entries.push({
        title: `${stepId.replace(/_/g, " ")} completed`,
        at: run.stepApprovals[stepId]?.approvedAt ?? task.updatedAt
      });
    }
  }

  return entries
    .sort((a, b) => Date.parse(b.at ?? "") - Date.parse(a.at ?? ""))
    .slice(0, 12);
}

/** Live run: the agent's state line while it runs, and its log in a bounded scroll region. */
export function LiveRunPanel({ task }: { task: HarnessTask }) {
  const runId = task.runId;
  const running = taskIsRunning(task) && Boolean(runId);
  const run = task.workflowRun;
  const planning = Boolean(run && (run.lastPlanningRunId === runId ||
    (running && run.currentStepId === run.reviewPolicy?.planningStepId)));
  const processing = taskIsProcessing(task);
  const live = running && !processing ? liveness(task) : null;
  return (
    <section class="wf-live-tail tk-live" aria-labelledby={`tk-live-h-${task.id}`}>
      <div class="wf-live-title">
        <h3 class="tk-h" id={`tk-live-h-${task.id}`}>{task.resolution === "completed" ? "Run activity" : "Live run"}</h3>
        {running ? <CapabilityBadge task={task} /> : null}
      </div>
      {processing ? <p class="wf-live-meta">Host verification in progress</p> : null}
      {live ? (
        <p class={`wf-live-meta${live.warn ? " warn" : ""}`}>
          <span dangerouslySetInnerHTML={{ __html: icon("activity", 12) }} />
          {live.text}
        </p>
      ) : null}
      {runId ? <RunActivityFeed runId={runId} planning={planning} /> : <p class="wf-desc muted">Nothing has run yet.</p>}
    </section>
  );
}

/** Milestones of the ticket, oldest last. Lives in the Details sheet. */
export function TimelineList({ task }: { task: HarnessTask }) {
  const entries = timelineEntries(task);
  return entries.length === 0 ? (
    <p class="wf-desc muted">No milestones recorded yet.</p>
  ) : (
    <div class="wf-milestones">
      {entries.map((entry) => (
        <div class="wf-milestone" key={`${entry.title}-${entry.at}`}>
          <span class="wf-milestone-dot" aria-hidden="true" />
          <span class="wf-milestone-title">{entry.title}</span>
          <span class="wf-milestone-time">{relativeTime(entry.at)}</span>
        </div>
      ))}
    </div>
  );
}
