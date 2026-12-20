import { projectToolActivity } from "../../shared/project-tool-names.ts";
import type { RunEvent } from "./events.ts";

export type RunActivityKind = "action" | "message" | "thinking" | "operator" | "status" | "error";

export interface RunActivityEntry {
  id: string;
  kind: RunActivityKind;
  title: string;
  detail?: string;
  text?: string;
  defaultExpanded: boolean;
  eventSeq: number;
  at: string;
  calls?: RunActivityCall[];
  operation?: string;
}

export interface RunActivityCall {
  eventSeq: number;
  at: string;
  tool?: string;
}

const READ_ONLY_TOOLS = new Set([
  "glob", "grep", "kernel_read", "list_files", "list_hooks", "list_runs", "list_skills",
  "list_tasks", "read_file", "read_run", "read_skill", "read_task"
]);

function shortToolName(tool?: string) {
  return tool?.toLowerCase().split(/(?:__|[.:/])/).at(-1) ?? "";
}

export function summarizeReadCalls(calls: RunActivityCall[]): string {
  const counts = { "skill read": 0, "file read": 0, "directory listing": 0, "project lookup": 0, "other read-only call": 0 };
  for (const call of calls) {
    if (projectToolActivity(call.tool)?.read) {
      counts["project lookup"]++;
      continue;
    }
    switch (shortToolName(call.tool)) {
      case "read_skill": counts["skill read"]++; break;
      case "read_file": counts["file read"]++; break;
      case "list_files": counts["directory listing"]++; break;
      default: counts["other read-only call"]++;
    }
  }
  return Object.entries(counts).filter(([, count]) => count > 0)
    .map(([label, count]) => `${count} ${label}${count === 1 ? "" : "s"}`).join(" · ");
}

function readOnlyCall(event: RunEvent): RunActivityCall | null {
  const tool = event.tool?.trim();
  if (!tool || !(projectToolActivity(tool)?.read || READ_ONLY_TOOLS.has(shortToolName(tool)))) return null;
  return { eventSeq: event.seq, at: event.at, tool };
}

export function deriveRunActivity(events: RunEvent[]): RunActivityEntry[] {
  return events.reduce<RunActivityEntry[]>(appendRunActivityEntry, []);
}

export function appendRunActivityEntry(entries: RunActivityEntry[], event: RunEvent): RunActivityEntry[] {
  const call = event.type === "tool_call" ? readOnlyCall(event) : null;
  if (call) {
    const previous = entries[entries.length - 1];
    if (previous?.calls) {
      const calls = [...previous.calls, call];
      return [...entries.slice(0, -1), {
        ...previous,
        title: `${calls.length} read-only ${calls.length === 1 ? "call" : "calls"}`,
        calls,
        eventSeq: event.seq,
        at: event.at
      }];
    }
    return [...entries, {
      id: `action-${event.seq}`,
      kind: "action",
      title: "1 read-only call",
      calls: [call],
      defaultExpanded: false,
      eventSeq: event.seq,
      at: event.at
    }];
  }
  const next = entryFromEvent(event);
  if (!next) return entries;

  const previous = entries[entries.length - 1];
  if (previous && canCoalesce(previous, next)) {
    return [
      ...entries.slice(0, -1),
      {
        ...previous,
        text: `${previous.text ?? ""}${next.text ?? ""}`,
        eventSeq: next.eventSeq,
        at: next.at
      }
    ];
  }

  return [...entries, next];
}

function entryFromEvent(event: RunEvent): RunActivityEntry | null {
  switch (event.type) {
    case "thinking_delta":
      return textEntry(event, "thinking", "Thinking", false);
    case "text_delta":
      return textEntry(event, "message", "Agent message", true);
    case "operator_message":
      return textEntry(event, "operator", "Operator message", true);
    case "tool_call": {
      const activity = projectToolActivity(event.tool);
      return {
        id: `action-${event.seq}`,
        kind: "action",
        title: activity?.title ?? event.tool ?? "tool",
        ...(activity && event.tool ? { operation: event.tool } : {}),
        defaultExpanded: true,
        eventSeq: event.seq,
        at: event.at
      };
    }
    case "permission_request":
      return {
        id: `action-${event.seq}`,
        kind: "action",
        title: "Permission requested",
        ...(event.text ? { text: event.text } : {}),
        defaultExpanded: true,
        eventSeq: event.seq,
        at: event.at
      };
    case "agent_status":
      return textEntry(event, "status", event.text ?? "Agent status", true);
    case "done":
      return {
        id: `status-${event.seq}`,
        kind: "status",
        title: "Agent turn complete",
        defaultExpanded: true,
        eventSeq: event.seq,
        at: event.at
      };
    case "error":
      return {
        id: `error-${event.seq}`,
        kind: "error",
        title: "Turn failed",
        ...(event.text ? { text: event.text } : {}),
        defaultExpanded: true,
        eventSeq: event.seq,
        at: event.at
      };
    default:
      return null;
  }
}

function textEntry(
  event: RunEvent,
  kind: RunActivityKind,
  title: string,
  defaultExpanded: boolean
): RunActivityEntry | null {
  if (!event.text) return null;
  return {
    id: `${kind}-${event.seq}`,
    kind,
    title,
    text: event.text,
    defaultExpanded,
    eventSeq: event.seq,
    at: event.at
  };
}

function canCoalesce(previous: RunActivityEntry, next: RunActivityEntry): boolean {
  return previous.kind === next.kind && (next.kind === "thinking" || next.kind === "message");
}
