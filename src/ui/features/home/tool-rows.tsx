import { useEffect, useState } from "preact/hooks";

import { navigate } from "@ui/app/router.js";
import { relativeTime } from "@ui/app/state.js";
import { errorToast } from "@ui/overlays/toast.js";
import type { ProviderConditionEntry } from "../../../core/agents/provider-conditions.ts";
import { GroupHead, QueueRow } from "./attention-section.js";
import { attentionGroup } from "./selectors.js";
import { markConditionRead, openToolConditions, TOOL_CONDITIONS_EVENT } from "./tool-conditions.js";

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

export function ToolsGroup({ entries }: { entries: ProviderConditionEntry[] }) {
  if (!entries.length) return null;
  const group = attentionGroup("tools");
  return (
    <section class="queue-group" aria-labelledby="home-section-tools" data-section="tools" data-attn={group.kind}>
      <GroupHead id="home-section-tools" title={group.title} kind={group.kind} iconName={group.icon} count={entries.length} />
      {entries.map((entry) => (
        <QueueRow
          key={entry.id}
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
      ))}
    </section>
  );
}
