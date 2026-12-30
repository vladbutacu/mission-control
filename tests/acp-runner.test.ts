import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runEventsFromAcpUpdate } from "../src/runners/acp/events.ts";
import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { AcpAgentRunner } from "../src/runners/acp/runner.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import type { AgentToolConfig, ModelPoolConfig } from "../src/core/agents/config/types.ts";
import type { HarnessTask } from "../src/core/types.ts";

describe("runEventsFromAcpUpdate", () => {
  it("maps message, thought, tool_call and tool_call_update", () => {
    expect(runEventsFromAcpUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } })).toEqual([
      { type: "text_delta", text: "hi" }
    ]);
    expect(runEventsFromAcpUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } })).toEqual([
      { type: "thinking_delta", text: "hmm" }
    ]);
    const toolCall = runEventsFromAcpUpdate({ sessionUpdate: "tool_call", title: "Edit", rawInput: { file: "x" } });
    expect(toolCall[0]).toMatchObject({ type: "tool_call", tool: "Edit" });
    const toolUpdate = runEventsFromAcpUpdate({ sessionUpdate: "tool_call_update", title: "Edit", status: "completed" });
    expect(toolUpdate[0]).toMatchObject({ type: "tool_result", tool: "Edit" });
  });

  it("ignores unknown updates", () => {
    expect(runEventsFromAcpUpdate({ sessionUpdate: "available_commands_update" })).toEqual([]);
    expect(runEventsFromAcpUpdate(null)).toEqual([]);
  });
});

const FAKE_ACP_SERVER = `#!/usr/bin/env node
let buf = "";
let rid = 1000;
let resumed = false;
let mcpNames = [];
const pending = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const clientRequest = (method, params) => new Promise((resolve) => { const id = rid++; pending.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });

process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && msg.method === undefined) {
      const r = pending.get(msg.id); if (r) { pending.delete(msg.id); r(msg); } continue;
    }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === "session/new") {
      mcpNames = (msg.params.mcpServers || []).map((s) => s.name);
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-session" } });
    } else if (msg.method === "session/load") {
      resumed = true;
      mcpNames = (msg.params.mcpServers || []).map((s) => s.name);
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/cancel") {
      process.exit(0);
    } else if (msg.method === "session/prompt") {
      const sid = msg.params.sessionId || "fake-session";
      const text = (msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
      if (text.includes("RATE_LIMIT")) {
        send({
          jsonrpc: "2.0",
          method: "_kiro.dev/session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "retry_warning",
              attempt: 3,
              maxAttempts: 3,
              delaySecs: 10,
              message: "Retrying in 10s (attempt 3/3)"
            }
          }
        });
        send({
          jsonrpc: "2.0",
          method: "_kiro.dev/error/rate_limit",
          params: {
            sessionId: sid,
            message: "Rate limit exceeded. Please wait a moment before trying again."
          }
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32603,
            message: "Internal error",
            data: "Encountered an error in the response stream: The request was throttled by the service (request_id: req-test)"
          }
        });
        return;
      }
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: resumed ? "resumed:Hello " : "Hello " } });
      if (text.startsWith("VERDICT ")) {
        update(sid, { sessionUpdate: "tool_call", toolCallId: "1", title: "Read", kind: "read" });
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.includes("Warning") ? "Example only:" : "Inspecting" } });
        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "1", title: "Read", status: "completed" });
        if (text.includes("Example")) {
          update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Example only:" } });
          update(sid, { sessionUpdate: "tool_call_update", toolCallId: "2", status: "in_progress" });
        }
        for (const part of [text.slice(8, 15), text.slice(15)]) {
          update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
        }
        if (!text.includes("Example")) update(sid, { sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }
      if (text.includes("MCP")) {
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mcp:" + mcpNames.join(",") + " " } });
      }
      update(sid, { sessionUpdate: "tool_call", title: "Edit", kind: "edit" });
      if (text.includes("HANG")) { return; } // never finish; test will abort
      const fsResp = await clientRequest("fs/write_text_file", { path: "../../etc/evil.txt", content: "x" });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: fsResp.error ? "fs-rejected " : "fs-ok " } });
      let permKind = "edit"; let permTitle = "Edit";
      if (text.includes("READTOOL")) { permKind = "read"; permTitle = "Read"; }
      if (text.includes("GENERICKIND")) { permKind = text.includes("READTOOL") ? "read" : "other"; permTitle = text.split("GENERICKIND ")[1].split(" ")[0]; }
      if (text.includes("UNKNOWNKIND")) { permKind = "other"; permTitle = "Unrecognized tool"; }
      if (text.includes("MISSINGKIND")) { permKind = undefined; permTitle = "Unrecognized tool"; }
      if (text.includes("SYMLINKWRITE")) {
        const symlinkResp = await clientRequest("fs/write_text_file", { path: "escape/evil.txt", content: "x" });
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: symlinkResp.error ? "symlink-rejected " : "symlink-ok " } });
      }
      const options = [{ optionId: "allow-1", kind: "allow_once" }];
      if (!text.includes("ALLOWONLY")) options.push({ optionId: "deny-1", kind: "reject_once" });
      const perm = await clientRequest("session/request_permission", { toolCall: { kind: permKind, title: permTitle }, options });
      const out = perm.result && perm.result.outcome;
      let decision = "cancelled";
      if (out && out.outcome === "selected") decision = out.optionId === "deny-1" ? "denied" : "approved";
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: decision + " " } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;

function kiroTool(command: string): AgentToolConfig {
  return {
    id: "kiro",
    displayName: "Kiro",
    command,
    adapter: "acp",
    enabled: true,
    builtin: false,
    supportsEffort: false,

    cli: {},
    usage: { kind: "usage-only" }
  };
}

function kiroPool(): ModelPoolConfig {
  return {
    id: "kiro-test",
    toolId: "kiro",
    displayName: "Kiro",
    modelArgs: [],
    modelEnv: {},
    capabilities: [],

    tier: "paid",
    usage: { kind: "usage-only" },
    usageSource: "none",
    enabled: true,
    builtin: false
  };
}

describe("AcpAgentRunner (fake ACP server)", () => {
  let root: string;
  let script: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-acp-"));
    await ensureHarnessRepository(root);
    script = path.join(root, "fake-acp.mjs");
    await writeFile(script, FAKE_ACP_SERVER, "utf8");
    await chmod(script, 0o755);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function request(extra: Partial<Parameters<AcpAgentRunner["runTurn"]>[0]>) {
    return {
      task: { id: "acp-task", targets: [] } as unknown as HarnessTask,
      prompt: "do it",
      cwd: root,
      turnNumber: 1,
      mode: "execute" as const,
      ...extra
    };
  }

  it("runs a full turn: streams events, auto-approves permission, rejects out-of-cwd writes", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const events: string[] = [];
    const result = await runner.runTurn(request({ onEvent: (e) => events.push(e.type) }));

    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe("fake-session");
    expect(result.reply).toContain("Hello");
    expect(result.reply).toContain("fs-rejected"); // write outside cwd was denied
    expect(result.reply).toContain("approved"); // permission auto-approved in execute mode
    expect(events).toContain("tool_call");
    expect(events).toContain("text_delta");
  });

  it("preserves contiguous verdict chunks after reviewer progress and a tool call", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() }, true);
    const verdict = JSON.stringify({ decision: "request_changes", summary: "Check scope", comments: [] });
    const result = await runner.runTurn(request({ mode: "plan", prompt: "VERDICT " + verdict }));
    expect(result.reply).toBe(verdict);
  });

  it.each(["Example", "Warning"])("does not approve when a tool update separates a warning from an example (%s)", async summary => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() }, true);
    const verdict = JSON.stringify({ decision: "approve", summary, comments: [] });
    const result = await runner.runTurn(request({ mode: "plan", prompt: "VERDICT " + verdict }));
    expect(result.reply).not.toBe(verdict);
    expect(result.reply).toContain("Example only:");
  });

  it("resumes a prior session via session/load", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const result = await runner.runTurn(request({ sessionId: "fake-session" }));
    expect(result.reply.startsWith("resumed:")).toBe(true);
  });

  it("streams and resumes a FreeHand turn while refusing planning before launch", async () => {
    const bundle = builtinAgentConfigBundle();
    const tool = bundle.tools.find(({ id }) => id === "freehand")!;
    const pool = bundle.pools.find(({ toolId }) => toolId === tool.id)!;
    await writeFile(script, FAKE_ACP_SERVER.replace('let buf = "";',
      'if (process.argv.slice(2).join(" ") !== "--provider copilot --model test-model acp") process.exit(2);\nlet buf = "";'));
    const runner = new AcpAgentRunner(tool.id, {
      tool: { ...tool, command: script }, pool: { ...pool, modelArgs: ["--provider", "copilot", "--model", "test-model"] }
    });
    const chunks: string[] = [];
    const first = await runner.runTurn(request({ onOutput: (text) => chunks.push(text) }));
    expect(first).toMatchObject({ exitCode: 0, sessionId: "fake-session" });
    expect(chunks.join("")).toContain("Hello");
    const resume = await runner.runTurn(request({ sessionId: "fake-session" }));
    expect(resume.reply).toMatch(/^resumed:/);
    const onProcessSpawn = vi.fn();
    const plan = await runner.runTurn(request({ mode: "plan", onProcessSpawn }));
    expect(plan.blockedReason).toMatch(/FreeHand cannot enforce read-only/);
    expect(onProcessSpawn).not.toHaveBeenCalled();
  });

  it("cancels an in-flight turn on abort", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    let aborted = false;
    const result = await runner.runTurn(
      request({
        prompt: "HANG please",
        onEvent: () => {
          if (!aborted) {
            aborted = true;
            runner.abort();
          }
        }
      })
    );
    expect(result.exitCode).toBe(1);
    expect(result.blockedReason).toContain("Stopped by operator");
  });

  it("rejects mutating tools via a reject option (not cancel) and keeps the turn alive in plan mode", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const result = await runner.runTurn(request({ mode: "plan" }));
    expect(result.exitCode).toBe(0); // denial must NOT cancel/refuse the turn
    expect(result.reply).toContain("fs-rejected");
    expect(result.reply).toContain("denied"); // selected the reject option
    expect(result.reply).not.toContain("cancelled");
  });

  it("allows only scoped reads and surfaces rejected unattended mutations", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const turn = (name: string) => runner.runTurn(request({
      mode: "plan", task: { source: "autonomy", targets: [] } as unknown as HarnessTask,
      prompt: "GENERICKIND " + name
    }));
    expect((await turn("mcp__mission-control__list_tasks")).reply).toContain("approved");
    expect((await turn("project_memory_capture")).blockedReason).toContain("project_memory_capture");
  });

  it("approves read-only tools in plan mode (by kind)", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const result = await runner.runTurn(request({ mode: "plan", prompt: "READTOOL please" }));
    expect(result.reply).toContain("approved");
    expect(result.reply).toContain("fs-rejected"); // writes still blocked in plan mode
  });

  it("fails safely when a plan-mode write offers only allow", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const result = await runner.runTurn(request({ mode: "plan", prompt: "ALLOWONLY" }));
    expect(result.exitCode).toBe(1);
    expect(result.blockedReason).toMatch(/read.only|plan mode/i);
    expect(result.reply).not.toContain("approved");
  });

  it.each(["project_memory_read", "project_memory_list", "project_memory_search", "project_evidence_search"])(
    "approves %s with an unknown kind in plan mode", async (title) => {
      const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
      const result = await runner.runTurn(request({ mode: "plan", prompt: `GENERICKIND ${title} please` }));
      expect(result.reply).toContain("approved");
    }
  );

  it.each(["GENERICKIND project_memory_capture", "READTOOL GENERICKIND mcp__mission-control__project_memory_capture"])(
    "rejects project capture in plan mode with %s", async (prompt) => {
      const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
      const result = await runner.runTurn(request({ mode: "plan", prompt }));
      expect(result.reply).toContain("denied");
    }
  );

  it("rejects an unknown ACP tool kind in plan mode", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const result = await runner.runTurn(request({ mode: "plan", prompt: "UNKNOWNKIND" }));

    expect(result.reply).toContain("denied");
    expect(result.reply).not.toContain("approved");
  });

  it("rejects a missing ACP tool kind in classify mode", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const result = await runner.runTurn(request({ mode: "classify", prompt: "MISSINGKIND" }));

    expect(result.reply).toContain("denied");
    expect(result.reply).not.toContain("approved");
  });

  it("rejects symlinked file requests that escape the workspace", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "harness-acp-outside-"));
    try {
      await writeFile(path.join(outside, "sentinel.txt"), "safe", "utf8");
      await symlink(outside, path.join(root, "escape"), "dir");
      const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
      const result = await runner.runTurn(request({ prompt: "SYMLINKWRITE" }));

      expect(result.reply).toContain("symlink-rejected");
      expect(await readFile(path.join(outside, "sentinel.txt"), "utf8")).toBe("safe");
    } finally {
      await rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("registers the mission-control MCP server when the turn carries harness root + run id", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const result = await runner.runTurn(request({ prompt: "MCP check", harnessRoot: root, runId: "run-1" }));
    expect(result.reply).toContain("mcp:mission-control");
  });

  it("omits MCP servers when harness context is absent", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const result = await runner.runTurn(request({ prompt: "MCP check" }));
    expect(result.reply).toContain("mcp:"); // echoed, but empty list
    expect(result.reply).not.toContain("mcp:mission-control");
  });

  it("surfaces Kiro ACP rate-limit details instead of only Internal error", async () => {
    const runner = new AcpAgentRunner("kiro", { tool: kiroTool(script), pool: kiroPool() });
    const events: string[] = [];
    const result = await runner.runTurn(
      request({
        prompt: "RATE_LIMIT please",
        onEvent: (event) => {
          if (event.type === "error") events.push(event.text ?? "");
        }
      })
    );

    expect(result.exitCode).toBe(1);
    expect(result.blockedReason).toContain("request was throttled");
    expect(result.blockedReason).toContain("req-test");
    expect(events).toContain("Rate limit exceeded. Please wait a moment before trying again.");
  });
});
