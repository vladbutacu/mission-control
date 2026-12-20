import { describeAgentEvent } from "../src/runners/activity-map.ts";

describe("describeAgentEvent — claude stream-json", () => {
  it("labels a file edit by basename", () => {
    const event = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "Edit", input: { file_path: "/repo/src/ui/styles.css" } }]
      }
    };
    expect(describeAgentEvent("claude", event)).toBe("editing styles.css");
  });

  it("labels a test run from a Bash command", () => {
    const event = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "Bash", input: { command: "npm run test" } }]
      }
    };
    expect(describeAgentEvent("claude", event)).toBe("running tests");
  });

  it("labels a git command with its subcommand", () => {
    const event = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "Bash", input: { command: "git push -u origin feat" } }]
      }
    };
    expect(describeAgentEvent("claude", event)).toBe("git push");
  });

  it("labels plain assistant text as writing a response", () => {
    const event = {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Working on it" }] }
    };
    expect(describeAgentEvent("claude", event)).toBe("writing a response");
  });

  it("returns null for the terminal result event", () => {
    expect(describeAgentEvent("claude", { type: "result", result: "done", session_id: "x" })).toBeNull();
  });

  it("keeps the qualified name visible for unrelated MCP tools", () => {
    const event = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "mcp__library__search", input: {} }]
      }
    };
    expect(describeAgentEvent("claude", event)).toBe("calling library search");
  });
});

describe("describeAgentEvent — codex --json", () => {
  it("labels an exec command begin", () => {
    const event = { msg: { type: "exec_command_begin", command: ["pytest", "-q"] } };
    expect(describeAgentEvent("codex", event)).toBe("running tests");
  });

  it("labels a patch apply by basename", () => {
    const event = { msg: { type: "patch_apply_begin", changes: [{ path: "src/core/tasks/tasks.ts" }] } };
    expect(describeAgentEvent("codex", event)).toBe("editing tasks.ts");
  });

  it("labels reasoning as thinking", () => {
    expect(describeAgentEvent("codex", { msg: { type: "agent_reasoning" } })).toBe("thinking");
  });

  it("returns null for unknown events", () => {
    expect(describeAgentEvent("codex", { msg: { type: "token_count", total: 42 } })).toBeNull();
  });
});

describe("project activity", () => {
  it.each([
    ["project_memory_search", "searching project notes"],
    ["project_evidence_search", "searching project activity"],
    ["project_memory_read", "reading a project note"],
    ["project_memory_list", "listing project notes"],
    ["project_memory_capture", "saving a project note"]
  ])("labels %s in both streaming formats", (tool, label) => {
    const name = `mcp__mission-control__${tool}`;
    const content = [{ type: "tool_use", name, input: { content: "private input" } }];
    expect(describeAgentEvent("claude", { type: "assistant", message: { content } })).toBe(label);
    expect(describeAgentEvent("codex", { type: "mcp_tool_call_begin", tool })).toBe(label);
    expect(describeAgentEvent("codex", { type: "item.started", item: {
      type: "mcp_tool_call", server: "mission-control", tool
    } })).toBe(label);
  });

  it("does not relabel an unrelated server's operation", () => {
    const tool = "project_memory_read";
    expect(describeAgentEvent("codex", { type: "mcp_tool_call_begin", tool, server: "other" }))
      .toBe("calling other.project_memory_read");
    expect(describeAgentEvent("codex", { msg: { type: "mcp_tool_call_begin", invocation: {
      server: "mission-control", tool
    } } })).toBe("reading a project note");
    expect(describeAgentEvent("codex", {
      type: "item.completed", item: { type: "mcp_tool_call", tool, server: "mission-control" }
    })).toBeNull();
  });
});
