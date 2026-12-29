import { useEffect, useState } from "preact/hooks";

import { navigate } from "@ui/app/router.js";
import { relativeTime } from "@ui/app/state.js";
import { errorToast } from "@ui/overlays/toast.js";
import type { ProviderConditionEntry } from "../../../core/agents/provider-conditions.ts";
import { GroupHead, Icon, QueueRow } from "./attention-section.js";
import { attentionGroup } from "./selectors.js";
import { dismissCondition, markConditionRead, openToolConditions, TOOL_CONDITIONS_EVENT } from "./tool-conditions.js";
import { canDismissCondition } from "../../../shared/provider-conditions.js";
import { PriorityRows } from "./priority-rows.js";

function detailFor(entry: ProviderConditionEntry): string {
  if (entry.resetAt) {
    const reset = new Date(entry.resetAt);
    if (!Number.isNaN(reset.getTime())) {
      return `Resets at ${reset.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    }
  }
  return entry.suggestedAction.label;
}

async function openCondition(entry: ProviderConditionEntry): Promise<void> {
  try {
    if (!entry.read) await markConditionRead(entry.id);
  } catch (error) {
    errorToast(error instanceof Error ? error.message : "Could not update the warning.");
  }
  if (entry.scope.taskId) navigate("task", entry.scope.taskId);
  else navigate("settings");
}

/** Open tool warnings as one more group of the queue. Resolved warnings leave. */
export function useToolConditions(): ProviderConditionEntry[] {
  const [entries, setEntries] = useState(openToolConditions());
  useEffect(() => {
    const sync = () => setEntries(openToolConditions());
    document.addEventListener(TOOL_CONDITIONS_EVENT, sync);
    sync();
    return () => document.removeEventListener(TOOL_CONDITIONS_EVENT, sync);
  }, []);
  return entries;
}

function DismissWarning({ entry }: { entry: ProviderConditionEntry }) {
  const [pending, setPending] = useState(false);
  async function dismiss() {
    setPending(true);
    try {
      await dismissCondition(entry);
    } catch (error) {
      errorToast(error instanceof Error ? error.message : "Could not dismiss the warning.");
    } finally {
      setPending(false);
    }
  }
  return (
    <button
      type="button"
      class="btn btn-ghost btn-icon"
      aria-label={`Dismiss ${entry.summary}`}
      title="Dismiss"
      disabled={pending}
      onClick={() => void dismiss()}
    >
      <Icon name="x" size={16} />
    </button>
  );
}

export function ToolsGroup({ entries }: { entries: ProviderConditionEntry[] }) {
  if (!entries.length) return null;
  const group = attentionGroup("tools");
  return (
    <section class="queue-group" aria-labelledby="home-section-tools" data-section="tools" data-attn={group.kind}>
      <GroupHead id="home-section-tools" title={group.title} kind={group.kind} iconName={group.icon} count={entries.length} />
      <PriorityRows section={group.id} title={group.title} entries={entries}
        identify={entry => ({ id: entry.id, updatedAt: entry.lastSeenAt })}
        label={entry => entry.summary}
        render={entry => (
        <div class="queue-tool" key={entry.id + ":" + entry.lastSeenAt}>
          <QueueRow
            title={entry.summary}
            project={entry.taskTitle ?? "Settings"}
            detail={detailFor(entry)}
            hot
            age={relativeTime(entry.lastSeenAt)}
            groupTitle={group.title}
            kind={group.kind}
            iconName={group.icon}
            onOpen={() => void openCondition(entry)}
          />
          {canDismissCondition(entry) && <DismissWarning entry={entry} />}
        </div>
      )} />
    </section>
  );
}
