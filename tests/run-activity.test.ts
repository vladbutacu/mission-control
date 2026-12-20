import { describe, expect, it, vi } from "vitest";

import {
  appendRunActivityEntry,
  deriveRunActivity,
  summarizeReadCalls,
  type RunActivityEntry
} from "../src/core/runs/activity.ts";
import { subscribeRunEventStream } from "../src/ui/data/run-events.ts";
import { runEventsFromStreamEvent } from "../src/core/runs/normalize-events.ts";
import type { RunEvent } from "../src/core/runs/events.ts";

function ev(partial: Partial<RunEvent> & { type: RunEvent["type"] }, seq: number): RunEvent {
  return { seq, at: new Date(seq).toISOString(), ...partial };
}

describe("run activity presentation", () => {
  it("collapses thinking by default while preserving the full text", () => {
    const entries = deriveRunActivity([
      ev({ type: "thinking_delta", text: "checking " }, 1),
      ev({ type: "thinking_delta", text: "the workflow" }, 2),
      ev({ type: "tool_call", tool: "bash", toolInput: "npm run test" }, 3),
      ev({ type: "text_delta", text: "Tests pass." }, 4),
      ev({ type: "done", exitCode: 0 }, 5)
    ]);

    expect(entries).toEqual<RunActivityEntry[]>([
      {
        id: "thinking-1",
        kind: "thinking",
        title: "Thinking",
        text: "checking the workflow",
        defaultExpanded: false,
        eventSeq: 2,
        at: new Date(2).toISOString()
      },
      {
        id: "action-3",
        kind: "action",
        title: "bash",
        defaultExpanded: true,
        eventSeq: 3,
        at: new Date(3).toISOString()
      },
      {
        id: "message-4",
        kind: "message",
        title: "Agent message",
        text: "Tests pass.",
        defaultExpanded: true,
        eventSeq: 4,
        at: new Date(4).toISOString()
      },
      {
        id: "status-5",
        kind: "status",
        title: "Agent turn complete",
        defaultExpanded: true,
        eventSeq: 5,
        at: new Date(5).toISOString()
      }
    ]);
  });

  it("updates incrementally without rebuilding previous entries", () => {
    let entries: RunActivityEntry[] = [];
    entries = appendRunActivityEntry(entries, ev({ type: "thinking_delta", text: "one " }, 1));
    entries = appendRunActivityEntry(entries, ev({ type: "thinking_delta", text: "two" }, 2));
    entries = appendRunActivityEntry(entries, ev({ type: "tool_call", tool: "edit" }, 3));
    entries = appendRunActivityEntry(entries, ev({ type: "thinking_delta", text: "three" }, 4));

    expect(entries.map((entry) => [entry.kind, entry.text, entry.eventSeq])).toEqual([
      ["thinking", "one two", 2],
      ["action", undefined, 3],
      ["thinking", "three", 4]
    ]);
  });

  it("records a Codex note save once and attributes remote names to their own server", () => {
    const tool = "project_memory_capture";
    const item = { type: "mcp_tool_call", server: "mission-control", tool, arguments: { content: "private input" } };
    const events = [
      { type: "item.started", item },
      { type: "item.completed", item: { ...item, result: "private result" } },
      { type: "mcp_tool_call_begin", server: "other", tool },
      { msg: { type: "mcp_tool_call_begin", invocation: { server: "mission-control", tool: "project_memory_read" } } }
    ].flatMap(event => runEventsFromStreamEvent("codex", event));
    expect(events).toEqual([
      { type: "tool_call", tool: "mission-control.project_memory_capture" },
      { type: "tool_call", tool: "other.project_memory_capture" },
      { type: "tool_call", tool: "mission-control.project_memory_read" }
    ]);
    const entries = deriveRunActivity(events.map((event, i) => ev(event, i + 1)));
    expect(entries.map(entry => entry.title)).toEqual([
      "Saving a project note", "other.project_memory_capture", "1 read-only call"
    ]);
  });

  it("groups the four project lookups and keeps a save separate", () => {
    const tools = [
      "project_memory_read", "mcp__mission-control__project_memory_search",
      "mission-control.project_memory_list", "mission-control/project_evidence_search",
      "mcp__mission-control__project_memory_capture"
    ];
    const entries = deriveRunActivity(tools.map((tool, i) =>
      ev({ type: "tool_call", tool, toolInput: { content: "hidden" } }, i + 1)));
    expect(entries).toMatchObject([
      { title: "4 read-only calls", calls: tools.slice(0, 4).map(tool => ({ tool })) },
      { title: "Saving a project note", operation: tools[4], defaultExpanded: true }
    ]);
    expect(summarizeReadCalls(entries[0]!.calls!)).toBe("4 project lookups");
    expect(JSON.stringify(entries)).not.toContain("hidden");
    const external = deriveRunActivity([ev({ type: "tool_call", tool: "mcp__other__project_memory_read" }, 1)]);
    expect(external[0]!.calls).toBeUndefined();
  });

  it("groups read-only calls without storing their arguments and leaves writes visible", () => {
    const entries = deriveRunActivity([
      ev({ type: "tool_call", tool: "read_file", toolInput: { path: "src/one.ts", token: "secret" } }, 1),
      ev({ type: "tool_call", tool: "list_files", toolInput: { path: "src" } }, 2),
      ev({ type: "tool_call", tool: "mcp__agentkit__read_skill", toolInput: { name: "review" } }, 3),
      ev({ type: "tool_call", tool: "write_file", toolInput: { path: "src/one.ts", content: "secret" } }, 4),
      ev({ type: "error", text: "Permission denied" }, 7)
    ]);

    expect(entries).toMatchObject([
      {
        kind: "action",
        title: "3 read-only calls",
        calls: [
          { eventSeq: 1, tool: "read_file" },
          { eventSeq: 2, tool: "list_files" },
          { eventSeq: 3, tool: "mcp__agentkit__read_skill" }
        ]
      },
      { kind: "action", title: "write_file", eventSeq: 4 },
      { kind: "error", title: "Turn failed", text: "Permission denied" }
    ]);
    expect(JSON.stringify(entries)).not.toContain("secret");
    expect(JSON.stringify(entries)).not.toContain("inspect code");
    expect(entries[0]).not.toHaveProperty("skills");
    expect(summarizeReadCalls(entries[0]!.calls!)).toBe("1 skill read · 1 file read · 1 directory listing");
  });

  it("counts a replayed event once when EventSource reconnects", () => {
    const transport = new EventTarget();
    vi.stubGlobal("EventSource", class { addEventListener = transport.addEventListener.bind(transport); close() {} });
    try {
      const received: number[] = [];
      const stop = subscribeRunEventStream("fixture", 0, (event) => received.push(event.seq));
      for (const seq of [1, 2, 1, 2, 3]) {
        transport.dispatchEvent(new MessageEvent("run-event", { data: JSON.stringify(ev({ type: "tool_call", tool: "read_skill" }, seq)) }));
      }
      stop();
      expect(received).toEqual([1, 2, 3]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("drops raw bookkeeping events from the operator activity feed", () => {
    expect(
      deriveRunActivity([
        ev({ type: "session_id", sessionId: "session-1" }, 1),
        ev({ type: "raw", text: "{\"type\":\"usage\"}" }, 2),
        ev({ type: "stderr", text: "warning" }, 3)
      ])
    ).toEqual([]);
  });
}
);
