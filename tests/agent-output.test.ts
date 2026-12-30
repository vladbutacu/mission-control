import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { marked } from "marked";

const fixturePath = (...parts: string[]) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", ...parts);

import {
  extractSessionIdFromStreamEvent,
  healStreamedMarkdown,
  normalizeEscapedNewlines,
  parseAgentOutput,
  parseAgentStreamOutput,
  parseGrokStreamingOutput,
  prepareTextForMarkdown,
  sanitizeAgentMessageBody
} from "../src/core/agents/output.ts";
import { processAgentStreamLine } from "../src/runners/headless.ts";
import { parseSteeringResult } from "../src/daemon/steering-result.ts";

describe("agent output normalization", () => {
  it.each(["approve", "request_changes"])("keeps a final %s verdict separate from Codex progress", decision => {
    const verdict = JSON.stringify({ decision, summary: "Checked coverage.", comments: decision === "approve" ? [] : ["Check the second registry"] });
    const stdout = ["Inspecting the plan.", verdict].map(text => JSON.stringify({
      type: "item.completed", item: { type: "agent_message", text }
    })).join("\n");
    expect(parseAgentOutput(stdout, "codex").reply).toBe(verdict);
  });

  it("preserves malformed reviewer whitespace for strict validation", () => {
    const text = String.raw`{\n"decision":"approve",\n"summary":"ok","comments":[]}`;
    const stdout = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
    expect(parseAgentOutput(stdout, "codex", { reviewer: true }).reply).toBe(text);
  });

  it("does not construct approval from two incomplete reviewer messages", () => {
    const stdout = ['{"decision":"approve",', '"summary":"OK","comments":[]}'].map(text =>
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })).join("\n");
    expect(parseAgentOutput(stdout, "codex", { reviewer: true }).reply).toBe('"summary":"OK","comments":[]}');
  });

  it("keeps context for a JSON decision that is not a review", () => {
    const messages = ["Design rationale", JSON.stringify({ decision: "use queued writes" })];
    const stdout = messages.map(text => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })).join("\n");
    expect(parseAgentOutput(stdout, "codex").reply).toBe(messages.join("\n\n"));
  });

  it("normalizes literal \\n sequences from leaked JSON plan text", () => {
    const raw = "\\n# Plan\\n\\nStep one\\n- item";
    expect(normalizeEscapedNewlines(raw)).toBe("\n# Plan\n\nStep one\n- item");
  });

  it("parses codex NDJSON streams into assistant text", () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_0", type: "agent_message", text: "Hello operator" }
      }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "What should I do next?" }
      })
    ].join("\n");

    expect(parseAgentStreamOutput(stdout)).toBe("Hello operator\n\nWhat should I do next?");
  });

  it("keeps every codex assistant message in parseAgentOutput (no truncation to the last)", () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-2" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_0", type: "agent_message", text: "Here are the tool questions." }
      }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "And the model pool questions." }
      })
    ].join("\n");

    expect(parseAgentOutput(stdout, "codex")).toEqual({
      reply: "Here are the tool questions.\n\nAnd the model pool questions.",
      sessionId: "thread-2"
    });
  });

  it.each(["codex", "kiro", "cursor", "claude", "opencode", "grok"])("keeps the final %s submission separate from progress", agent => {
    const content = "Verified.\n\n1. Tests passed.\n2. Ready.";
    const submit = JSON.stringify({ outcome: "submit", files: ["a.ts"], content });
    const messages = ["Inspecting", "Running checks", submit];
    const stdout = agent === "grok" ? [
      { type: "text", data: "Running checks" }, { type: "thought", data: "Finished" },
      { type: "text", data: submit.slice(0, 10) }, { type: "text", data: submit.slice(10) }
    ].map(event => JSON.stringify(event)).join("\n") : messages.map(text => JSON.stringify(
      ["claude", "opencode"].includes(agent) ? { type: "assistant", message: { content: [{ type: "text", text }] } } :
      { type: "item.completed", item: { type: "agent_message", text } }
    )).join("\n");
    expect(parseSteeringResult(parseAgentOutput(stdout, agent).reply).outcome)
      .toEqual({ kind: "submit", files: ["a.ts"], content });
  });

  it("never submits from earlier messages, tool output or examples inside prose", () => {
    const submit = JSON.stringify({ outcome: "submit", files: ["a.ts"], content: "Ready" });
    const message = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
    const tool = JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: submit } });
    for (const stdout of [[message(submit), message("Wait")], [message("Waiting"), tool], [message("Example:\n\n" + submit)]]) {
      expect(parseSteeringResult(parseAgentOutput(stdout.join("\n"), "codex").reply).outcome).toBeUndefined();
    }
  });

  it("preserves escaped newlines inside structured JSON replies", () => {
    const outcome = {
      outcome: "artifact",
      content: "CSV output preserves leading zeroes.\nA second line.\nA third line.",
      steeringReceipts: [{ id: "89d8ee1a-d0d5-48da-9bdd-f52bd2d93984", evidence: "The artifact includes the correction." }]
    };
    const stdout = JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: JSON.stringify(outcome) }
    });

    const reply = parseAgentOutput(stdout, "codex").reply;
    expect(reply).toBe(JSON.stringify(outcome));
    expect(parseSteeringResult(reply)).toMatchObject({
      receipts: new Map([[outcome.steeringReceipts[0]!.id, outcome.steeringReceipts[0]!.evidence]]),
      outcome: { kind: "artifact", content: outcome.content }
    });
  });

  it("still normalizes escaped newlines in plain assistant replies", () => {
    const stdout = JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "\\n# Plan\\n\\nStep one" }
    });

    expect(parseAgentOutput(stdout, "codex").reply).toBe("\n# Plan\n\nStep one");
  });

  it("preserves JSON keys and strings when sanitizing an investigation reply", () => {
    const json = String.raw`{"east Before":false,"eastBefore":true,"investigation":"heading\nbody\nlast line"}`;
    const prefix = "### Investigation turn 1\n\n";

    expect(sanitizeAgentMessageBody(json)).toBe(json);
    expect(sanitizeAgentMessageBody(prefix + json)).toBe(prefix + json);
  });

  it.each(["bare", "fenced"])("preserves a %s JSON artifact through storage and Markdown rendering", format => {
    const json = JSON.stringify({
      eastBefore: true,
      replacementBody: "if (pickup) {\n  return 0;\n}",
      source: "checkoutTotal | delivery.mjs"
    }, null, 2);
    const evidence = format === "fenced" ? "```json\n" + json + "\n```" : json;
    const artifact = "<proposed_plan>\n" + evidence + "\n\nReproductionChecking the original input.\n</proposed_plan>";
    const stdout = [
      { type: "thread.started", thread_id: "artifact-session" },
      { type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ outcome: "artifact", content: artifact }) } }
    ].map(event => JSON.stringify(event)).join("\n");

    const body = parseSteeringResult(parseAgentOutput(stdout, "codex").reply).replyBody;
    const stored = sanitizeAgentMessageBody(body);
    expect(stored).toContain(evidence);
    expect(stored).toContain("Reproduction Checking the original input.");
    expect(sanitizeAgentMessageBody(stored)).toBe(stored);
    expect(prepareTextForMarkdown(stored)).toContain(evidence);
  });

  it("retains a JSON deliverable after a streamed progress message", () => {
    const json = String.raw`{"replacementBody":"{\n  return 0;\n}","expectedTotal":3000}`;
    const stdout = ["Inspecting the source.", json].map(text => JSON.stringify({
      type: "item.completed", item: { type: "agent_message", text }
    })).join("\n");
    const reply = "Inspecting the source.\n\n" + json;

    expect(parseAgentOutput(stdout, "codex").reply).toBe(reply);
    expect(sanitizeAgentMessageBody(stdout)).toBe(reply);
    expect(sanitizeAgentMessageBody("Runner starting.\n" + stdout)).toBe(reply);
  });

  it("only unwraps plan markers outside JSON strings", () => {
    const json = JSON.stringify({ content: "<proposed_plan>\nexample\n</proposed_plan>", eastBefore: true });
    const prefix = "### Investigation turn 1\n\n";

    expect(prepareTextForMarkdown(prefix + json)).toBe(prefix + json);
    expect(prepareTextForMarkdown("<proposed_plan>\n" + json + "\n</proposed_plan>")).toBe(json);
  });

  it("keeps adjacent JSON results when they are not provider events", () => {
    const body = '{"eastBefore":true}\n\n{"checkoutTotal":3000}';

    expect(sanitizeAgentMessageBody(body)).toBe(body);
  });

  it("extracts codex thread_id from thread.started events", () => {
    const event = { type: "thread.started", thread_id: "thread-abc-123" };
    expect(extractSessionIdFromStreamEvent(event)).toBe("thread-abc-123");
  });

  it("extracts claude session_id from stream events", () => {
    const event = { type: "assistant", session_id: "claude-sess-9", message: { content: [] } };
    expect(extractSessionIdFromStreamEvent(event)).toBe("claude-sess-9");
  });

  it("does not treat claude system init protocol events as step conversation text", () => {
    const stdout = [
      JSON.stringify({
        type: "system",
        subtype: "init",
        cwd: "/home/user/harness/data/state/worktrees/946cca947769",
        session_id: "31414f5c-c37d-4dd2-a2da-7eb855821f23",
        tools: ["Task", "AskUserQuestion", "Bash", "Edit"]
      }),
      JSON.stringify({
        type: "assistant",
        session_id: "31414f5c-c37d-4dd2-a2da-7eb855821f23",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "Bash",
              input: { command: "npm run test" }
            }
          ]
        }
      })
    ].join("\n");

    expect(parseAgentOutput(stdout, "claude")).toEqual({
      reply: "",
      sessionId: "31414f5c-c37d-4dd2-a2da-7eb855821f23"
    });
    expect(sanitizeAgentMessageBody(stdout)).toBe("");
  });

  it("fires onSessionId while processing streamed NDJSON lines", () => {
    const seen: string[] = [];
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-live-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_0", type: "agent_message", text: "Hello" }
      })
    ];

    for (const line of lines) {
      processAgentStreamLine(line, "codex", {
        onSessionId: (id) => seen.push(id)
      });
    }

    expect(seen).toEqual(["thread-live-1"]);
  });

  it("parses grok streaming-json thought/text chunks into readable text", () => {
    const stdout = [
      JSON.stringify({ type: "thought", data: "The" }),
      JSON.stringify({ type: "thought", data: " user" }),
      JSON.stringify({ type: "text", data: "Planning " }),
      JSON.stringify({ type: "text", data: "scope discovery." }),
      JSON.stringify({
        type: "end",
        stopReason: "EndTurn",
        sessionId: "grok-sess-stream-1"
      })
    ].join("\n");

    expect(parseGrokStreamingOutput(stdout)).toEqual({
      reply: "Planning scope discovery.",
      sessionId: "grok-sess-stream-1"
    });
    expect(parseAgentOutput(stdout, "grok")).toEqual({
      reply: "Planning scope discovery.",
      sessionId: "grok-sess-stream-1"
    });
    expect(parseAgentStreamOutput(stdout)).toBe("Planning scope discovery.");
  });

  it("parses grok streaming-json errors without leaking raw NDJSON", () => {
    const stdout = JSON.stringify({
      type: "error",
      message: "Internal error: Model does not support parameter reasoningEffort."
    });

    expect(parseGrokStreamingOutput(stdout).reply).toBe(
      "Internal error: Model does not support parameter reasoningEffort."
    );
    expect(sanitizeAgentMessageBody(stdout)).toBe(
      "Internal error: Model does not support parameter reasoningEffort."
    );
  });

  it("sanitizes stored planning turn messages that still contain raw JSON", () => {
    const rawBody = [
      "### Planning turn 1",
      "",
      '{"type":"thread.started","thread_id":"thread-plan-1"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"\\\\n# Core Quality Gate Test Coverage Plan\\\\n\\\\nAdd tests for src/core."}}'
    ].join("\n");

    const cleaned = sanitizeAgentMessageBody(rawBody);
    expect(cleaned).toContain("### Planning turn 1");
    expect(cleaned).toContain("# Core Quality Gate Test Coverage Plan");
    expect(cleaned).not.toContain('{"type":"thread.started"');
    expect(cleaned).not.toContain("\\n# Core");
  });

  it("recovers grok text chunks when JSON data spans multiple physical lines", () => {
    const stdout = [
      '{"type":"text","data":"apply"}',
      '{"type":"text","data":"<"}',
      '{"type":"text","data":"pro"}',
      '{"type":"text","data":"posed"}',
      '{"type":"text","data":"_plan"}',
      '{"type":"text","data":">',
      '"}',
      '{"type":"text","data":"#"}',
      '{"type":"text","data":" Plan"}',
      JSON.stringify({ type: "end", sessionId: "sess-broken-json-1" })
    ].join("\n");

    expect(parseGrokStreamingOutput(stdout).reply).toContain("<proposed_plan>\n# Plan");
  });

  it("heals streamed markdown and renders headings from a real grok planning run", () => {
    const raw = readFileSync(fixturePath("grok-quality-gate-planning-stream.txt"), "utf8");
    const prepared = prepareTextForMarkdown(`### Planning turn 1\n\n${parseGrokStreamingOutput(raw).reply}`);

    expect(prepared).toContain("# Quality Gate");
    expect(prepared).toContain("## Problem");
    expect(prepared).toContain("## Success Criteria");
    expect(prepared).not.toMatch(/<proposed_plan#/i);
    expect(prepared).not.toContain("testsChecking");

    const html = marked.parse(prepared) as string;
    expect(html).toContain("<h1");
    expect(html).toContain("<h2");
    expect(html).toContain("<li");
    expect(html).toContain("<li");
  });

  it("heals glued sentences and markdown headings", () => {
    const raw = "testsChecking how quality works## ProblemNo tests exist- Add tests";
    const healed = healStreamedMarkdown(raw);
    expect(healed).toContain("tests Checking");
    expect(healed).toContain("## Problem\n\nNo");
    expect(healed).toContain("\n- Add tests");
  });

  it("sanitizes stored grok planning turn messages that still contain raw JSON", () => {
    const rawBody = [
      "### Planning turn 1",
      "",
      JSON.stringify({ type: "thought", data: "Investigating quality gate." }),
      JSON.stringify({ type: "text", data: "Planning scope discovery for the core quality gate." }),
      JSON.stringify({ type: "text", data: "\n\n<proposed_plan>\n# Core plan\n</proposed_plan>" }),
      JSON.stringify({ type: "end", sessionId: "sess-plan-2" })
    ].join("\n");

    const cleaned = sanitizeAgentMessageBody(rawBody);
    expect(cleaned).toContain("### Planning turn 1");
    expect(cleaned).toContain("Planning scope discovery for the core quality gate.");
    expect(cleaned).toContain("<proposed_plan>");
    expect(cleaned).not.toContain('{"type":"thought"');
    expect(cleaned).not.toContain('{"type":"text"');
  });

  it("extracts codex turn.failed error message as errorReason", () => {
    const stdout = JSON.stringify({
      type: "turn.failed",
      error: { message: "You've hit your usage limit. Try again later." }
    });
    expect(parseAgentOutput(stdout, "codex").errorReason).toBe(
      "You've hit your usage limit. Try again later."
    );
  });

  it("falls back to a top-level codex type:error when no turn.failed is present", () => {
    const stdout = JSON.stringify({ type: "error", message: "request rejected upstream" });
    expect(parseAgentOutput(stdout, "codex").errorReason).toBe("request rejected upstream");
  });

  it("unwraps a double-encoded JSON error message to its inner message", () => {
    const inner = JSON.stringify({
      type: "error",
      status: 400,
      error: {
        type: "invalid_request_error",
        message: "The 'gpt-5.6-sol' model requires a newer version of Codex."
      }
    });
    const stdout = JSON.stringify({ type: "turn.failed", error: { message: inner } });
    expect(parseAgentOutput(stdout, "codex").errorReason).toBe(
      "The 'gpt-5.6-sol' model requires a newer version of Codex."
    );
  });

  it("does not treat benign codex item.completed warnings as the failure reason", () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-warn" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_0", type: "error", message: "Under-development features enabled." }
      }),
      JSON.stringify({ type: "turn.started" })
    ].join("\n");
    expect(parseAgentOutput(stdout, "codex").errorReason).toBeUndefined();
  });

  it("surfaces the real reason from a captured codex usage-limit run", () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "019f4c16-d1f6-7a41-a75c-4ed1cfcbcb03" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_0", type: "error", message: "Under-development features enabled." }
      }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "error",
        message:
          "You've hit your usage limit. Upgrade to Pro, visit settings/usage to purchase more credits or try again at 3:52 PM."
      }),
      JSON.stringify({
        type: "turn.failed",
        error: {
          message:
            "You've hit your usage limit. Upgrade to Pro, visit settings/usage to purchase more credits or try again at 3:52 PM."
        }
      })
    ].join("\n");
    expect(parseAgentOutput(stdout, "codex").errorReason).toContain("You've hit your usage limit");
  });

  it("surfaces the real reason from a captured codex unsupported-model run", () => {
    const inner = JSON.stringify({
      type: "error",
      status: 400,
      error: {
        type: "invalid_request_error",
        message:
          "The 'gpt-5.6-sol' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again."
      }
    });
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "019f4b92-6edd-7870-8f97-a1262616ffed" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_0", type: "error", message: "Under-development features enabled." }
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_1",
          type: "error",
          message: "Model metadata for `gpt-5.6-sol` not found. Defaulting to fallback metadata."
        }
      }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "error", message: inner }),
      JSON.stringify({ type: "turn.failed", error: { message: inner } })
    ].join("\n");
    expect(parseAgentOutput(stdout, "codex").errorReason).toBe(
      "The 'gpt-5.6-sol' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again."
    );
  });

  it("extracts grok type:error as errorReason", () => {
    const stdout = JSON.stringify({
      type: "error",
      message: "Model grok-composer-2.5-fast does not support parameter reasoningEffort."
    });
    expect(parseAgentOutput(stdout, "grok").errorReason).toBe(
      "Model grok-composer-2.5-fast does not support parameter reasoningEffort."
    );
  });

  it("extracts claude result is_error as errorReason", () => {
    const stdout = [
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "claude-sess-limit",
        model: "glm-5.2"
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "claude-sess-limit",
        is_error: true,
        api_error_status: 429,
        result:
          "You've hit your usage limit for glm-5.2. Upgrade to Pro or try again later."
      })
    ].join("\n");

    expect(parseAgentOutput(stdout, "claude").errorReason).toContain("usage limit");
  });

  it("prefers claude result text over empty errors[] and misleading subtype", () => {
    const stdout = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      errors: [],
      result: "There's an issue with the selected model (glm-5.2). You may not have access to it."
    });

    expect(parseAgentOutput(stdout, "claude").errorReason).toContain("glm-5.2");
  });

  it("maps claude error_max_budget_usd subtype to a readable failure", () => {
    const stdout = JSON.stringify({
      type: "result",
      subtype: "error_max_budget_usd",
      is_error: true,
      result: "Budget exceeded: the request cost more than the allowed $0.05"
    });

    expect(parseAgentOutput(stdout, "claude").errorReason).toContain("Budget exceeded");
  });
});

it("keeps an example warning in the same OpenCode review message", () => {
  const verdict = JSON.stringify({ decision: "approve", summary: "OK", comments: [] });
  const part = (messageID: string, text: string) => JSON.stringify({ type: "text", part: { messageID, text } });
  const review = (id: string) => parseAgentOutput([part("a", "Example only:"), part(id, verdict)].join("\n"), "opencode", { reviewer: true });
  expect(review("a").reply).toContain("Example only:");
  expect(review("b").reply).toBe(verdict);
});

it("rejects ambiguous OpenCode reviewer parts without message IDs", () => {
  const stdout = ['{"decision":"approve",', '"summary":"OK","comments":[]}']
    .map(text => JSON.stringify({ type: "text", part: { text } })).join("\n");
  expect(parseAgentOutput(stdout, "opencode", { reviewer: true }).reply).toBe("");
});

it("reads OpenCode text parts without treating tool output as the answer", () => {
  const events = [
    { type: "tool_use", part: { text: "not the answer" } },
    { type: "text", part: { type: "text", text: "Evidence verified." } }
  ];
  expect(parseAgentOutput(events.map(event => JSON.stringify(event)).join("\n"), "opencode").reply).toBe("Evidence verified.");
});

describe("Pi JSON streams", () => {
  const sessionId = "f9618720-eedd-44ff-bbbe-0db5981aa998";
  const header = { type: "session", id: sessionId };
  const end = { type: "agent_end", willRetry: false };
  const settled = { type: "agent_settled", aborted: false };
  const message = (stopReason: string) => ({
    type: "message_end", message: { role: "assistant", stopReason,
      content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "answer" }],
      usage: { input: 20, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 30 } }
  });
  const parse = (...events: unknown[]) => parseAgentOutput(events.map(event => JSON.stringify(event)).join("\n"), "pi");
  it("requires a finished turn and a successful final assistant message", () => {
    expect(parse(header, message("stop"), end, settled)).toEqual({ sessionId, reply: "answer" });
    expect(parse(header, message("stop"), end).errorReason).toBeTruthy();
    expect(parse(header, message("stop"), end, { ...settled, aborted: true }).errorReason).toMatch(/aborted/);
    expect(parse(header, message("stop"), { ...end, willRetry: true }, settled).errorReason).toBeTruthy();
    expect(parse(header, message("stop")).errorReason).toBeTruthy();
    for (const reason of ["aborted", "error", "length", "toolUse"]) {
      expect(parse(header, message("stop"), message(reason), end, settled)).toMatchObject({ reply: "", errorReason: expect.any(String) });
    }
  });
  it("streams text and tools and counts only completed message usage", () => {
    const events: unknown[] = [];
    for (const row of [header, { type: "message_update", usage: { totalTokens: 10 },
      assistantMessageEvent: { type: "text_delta", delta: "hi" } },
      { type: "tool_execution_start", toolName: "read", args: { path: "x" } },
      { type: "tool_execution_end", result: "ok" }, message("stop")]) {
      processAgentStreamLine(JSON.stringify(row), "pi", { onEvent: e => events.push(e) });
    }
    expect(events).toMatchObject([{ type: "session_id", sessionId }, { type: "text_delta", text: "hi" },
      { type: "tool_call", tool: "read" }, { type: "tool_result", toolResult: "ok" },
      { type: "usage", usageMode: "delta", usage: { inputTokens: 20, outputTokens: 5, cachedInputTokens: 3, cacheWriteTokens: 2 } }]);
  });
});
