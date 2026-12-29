import { useState } from "preact/hooks";
import type { HarnessTask } from "@ui/app/types.js";
import { api } from "@ui/data/api.js";
import { errorToast } from "@ui/overlays/toast.js";
import type { ProviderConditionSnapshot, ProviderConditionEntry } from "../../../core/agents/provider-conditions.ts";
import type { AttentionSection } from "./selectors.js";
import { changePriority, deferredTasks, preference, type PriorityItem } from "./priorities.js";

export function PriorityControls({ section, task }: { section: AttentionSection; task: HarnessTask }) {
  return <QueuePriorityControls id={section.id} title={section.title} item={task} label={task.title} items={section.tasks} />;
}

export function QueuePriorityControls({ id, title, item: task, label, items: tasks }: {
  id: string; title: string; item: PriorityItem; label: string; items: PriorityItem[];
}) {
  const { pinned, rank } = preference(id, task);
  const position = tasks.indexOf(task);
  function change(action: Parameters<typeof changePriority>[3], target?: HTMLElement) {
    try {
      const details = target?.closest("details");
      changePriority(id, task, tasks, action);
      if (details) requestAnimationFrame(() => {
        if (target?.isConnected && !(target as HTMLButtonElement).disabled) target.focus();
        else details.querySelector("summary")?.focus();
      });
    }
    catch { errorToast("Could not save queue preferences."); }
  }
  function canMove(index: number) {
    const other = tasks[index];
    return !!other && !!preference(id, other).pinned === !!pinned;
  }
  return <details class="backlog-details">
    <summary aria-label={"Priority for " + label}>{pinned ? "Pinned" : rank !== undefined ? "Custom order" : "Priority"}</summary>
    <div class="backlog-meta">
      <small>{title} · {label}{task.updatedAt ? " · Updated " + new Date(task.updatedAt).toLocaleString() : ""}</small>
      <button class="btn btn-sm" type="button" onClick={() => change("pin")}>{pinned ? "Unpin" : "Pin"}</button>
      {(["up", "down"] as const).map(direction => <button key={direction} class="btn btn-sm" type="button"
        disabled={!canMove(position + (direction === "up" ? -1 : 1))} onClick={e => change(direction, e.currentTarget)}>Move {direction}</button>)}
      {id === "resumable" && <>
        <button class="btn btn-sm" type="button" onClick={() => change("snooze")}>Snooze 1 hour</button>
        <button class="btn btn-sm" type="button" onClick={() => change("dismiss")}>Dismiss reminder</button>
      </>}
    </div>
  </details>;
}

export function QueueHistory({ tasks }: { tasks: HarnessTask[] }) {
  const [warnings, setWarnings] = useState<ProviderConditionEntry[]>([]);
  const [error, setError] = useState("");
  const deferred = deferredTasks(tasks);
  async function load() {
    try {
      const entries: ProviderConditionEntry[] = [];
      let cursor = "";
      do {
        const page = await api<ProviderConditionSnapshot>("/api/provider-conditions?dismissed=1&pageSize=100&cursor=" + encodeURIComponent(cursor));
        if (!page?.entries || (page.nextCursor && page.nextCursor === cursor)) throw Error();
        entries.push(...page.entries);
        cursor = page.nextCursor ?? "";
      } while (cursor);
      setWarnings(entries);
      setError("");
    } catch { setError("Dismissed warnings unavailable."); }
  }
  async function restore({ id, lastSeenAt }: ProviderConditionEntry) {
    try {
      await api("/api/provider-conditions/restore", { method: "POST", body: JSON.stringify({ id, lastSeenAt }) });
      document.dispatchEvent(new Event("harness:provider-condition-refresh"));
      await load();
    } catch { setError("Warning changed. Reopen history."); }
  }
  return <details class="backlog-details" onToggle={e => { if (e.currentTarget.open) void load(); }}>
    <summary>Deferred and dismissed{deferred.length ? " · " + deferred.length : ""}</summary>
    {error && <div role="alert">{error}</div>}
    {deferred.map(task => {
      const until = preference("resumable", task).until;
      return <div key={task.id} class="backlog-meta">{task.title} · {task.projectId} · {until ? new Date(until).toLocaleString() : "Dismissed"}
        <button class="btn btn-sm" type="button" onClick={() => changePriority("resumable", task, [], "restore")}>Restore</button>
      </div>;
    })}
    {warnings.map(entry => <div key={entry.id} class="backlog-meta">{entry.summary}
      <button class="btn btn-sm" type="button" onClick={() => void restore(entry)}>Restore</button>
    </div>)}
    {!error && !warnings.length && !deferred.length && <span>No deferred decisions</span>}
  </details>;
}
