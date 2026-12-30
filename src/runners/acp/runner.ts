import { structuredReply, tryJson } from "../../core/agents/output-utils.ts";
import { taskIsolation } from "../../core/agents/isolation/boundary.ts";
import { isReadTool } from "../../mcp/read-tools.ts";
import { missionTool } from "../../mcp/tool-outcome.ts";
import { turnEnvironment, withTurnSession } from "../project-session.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

import { resolveMissionControlLauncher } from "../../mcp/launcher.ts";
import type { AgentToolConfig, ModelPoolConfig } from "../../core/agents/config/types.ts";
import type { ToolId } from "../../core/types.ts";
import { containedPath } from "../../core/paths/contained.ts";
import type { AgentRunner, AgentTurnRequest, AgentTurnResult } from "../types.ts";
import { launchModeFailure } from "../adapter.ts";
import { signalProvider } from "../provider-process.ts";
import { AcpConnection, AcpResponseError } from "./client.ts";
import { runEventsFromAcpNotification, runEventsFromAcpUpdate } from "./events.ts";
import { resolveAgentLaunchPlan } from "../../core/agents/runtime/launch.ts";

type Json = Record<string, unknown>;

export interface AcpLaunchContext {
  tool: AgentToolConfig;
  pool: ModelPoolConfig;
}

/**
 * Runs the Kiro CLI (and any future ACP agent) over the Agent Client Protocol:
 * a newline-delimited JSON-RPC session on the CLI's stdio. Unlike the headless
 * runner, the agent drives client-bound requests (permissions, file IO) that we
 * service here. ACP has no in-prompt operator input, so this is a structured
 * stream runner (no LiveAgentRunner / mid-turn input).
 */
export class AcpAgentRunner implements AgentRunner {
  agent: ToolId;
  private readonly tool: AgentToolConfig;
  private readonly pool: ModelPoolConfig;
  private connection: AcpConnection | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private trackedProcessGroup = false;
  private sessionId: string | undefined;
  private aborted = false;

  private readonly reviewer: boolean;

  constructor(agent: ToolId, launch: AcpLaunchContext, reviewer = false) {
    this.reviewer = reviewer;
    this.agent = agent;
    this.tool = launch.tool;
    this.pool = launch.pool;
  }

  abort(): void {
    this.aborted = true;
    if (this.connection && this.sessionId) {
      this.connection.notify("session/cancel", { sessionId: this.sessionId });
    }
    this.connection?.close();
    if (this.child) signalProvider(this.child, this.trackedProcessGroup, "SIGTERM");
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    if (request.harnessRoot && await taskIsolation(request.harnessRoot, request.task.projectId, request.task.id)) {
      const reason = "ACP is unavailable for isolated projects. Select a headless capable agent.";
      return { reply: "", exitCode: 1, command: this.tool.command, blockedReason: reason, rawLog: reason };
    }
    this.aborted = false;
    return withTurnSession(request, this.agent, this.reviewer, ticket => this.launchTurn(request, ticket));
  }

  private async launchTurn(request: AgentTurnRequest, ticket: string | undefined): Promise<AgentTurnResult> {
    this.sessionId = undefined;
    const failure = launchModeFailure(this.tool, request.mode ?? "execute");
    if (failure) {
      return { reply: "", exitCode: 1, command: this.tool.command, blockedReason: failure, rawLog: failure };
    }
    const processGroup = Boolean(request.onProcessSpawn) && process.platform !== "win32";
    this.trackedProcessGroup = processGroup;
    const planMode = request.mode === "plan" || request.mode === "classify";
    const args = this.tool.id === "freehand" ? [...this.pool.modelArgs, "acp"] : ["acp", ...this.pool.modelArgs];
    const plan = await resolveAgentLaunchPlan(this.tool, this.pool, {
      cwd: request.cwd,
      args,
      env: this.pool.modelEnv
    });
    const fullCommand = [plan.command, ...args].join(" ");
    if (!plan.available || this.aborted) {
      const reason = this.aborted ? "Stopped by operator" : plan.diagnostics[0]?.message ?? `Failed to resolve ${this.agent}`;
      return { reply: "", exitCode: 1, command: fullCommand, blockedReason: reason, rawLog: reason };
    }

    const child = spawn(plan.command, args, {
      cwd: request.cwd,
      env: turnEnvironment(plan.env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: processGroup
    });
    const connection = new AcpConnection(child);
    this.connection = connection;
    this.child = child;
    const exited = new Promise<void>((resolve) => child.once("close", resolve));
    child.on("error", () => { /* The close event rejects pending requests. */ });
    child.stdin.on("error", () => { /* The process was stopped before the write completed. */ });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    let permissionFailure: string | undefined;
    const unattended = request.task.source === "autonomy" && planMode;
    const calls = new Map<string, string>();
    const failed = (name: string) => { permissionFailure = `Mission Control tool failed or was denied: ${name}.`; };
    this.registerClientHandlers(connection, request.cwd, planMode, () => {
      permissionFailure = "Read-only mode could not reject an unrecognized ACP tool.";
      if (this.sessionId) connection.notify("session/cancel", { sessionId: this.sessionId });
      connection.close();
      signalProvider(child, processGroup, "SIGTERM");
    }, unattended ? failed : undefined);

    let reply = "";
    let resultBoundary = 0;
    let afterResult = false;
    connection.onNotification((method, params) => {
      if (unattended && method === "session/update") {
        const update = (params as Json)["update"] as Json | undefined;
        const id = String(update?.["toolCallId"] ?? "");
        const name = missionTool(update?.["title"]) ?? calls.get(id);
        if (name && id) calls.set(id, name);
        if (name && update?.["status"] === "failed") failed(name);
      }
      const events = method === "session/update"
        ? runEventsFromAcpUpdate((params as Json)["update"])
        : runEventsFromAcpNotification(method, params);
      for (const event of events) {
        request.onEvent?.(event);
        if (this.reviewer && (event.type === "tool_call" || event.type === "thinking_delta")) {
          resultBoundary = 0;
          afterResult = false;
          reply = "";
        }
        if (this.reviewer && event.type === "tool_result") {
          const status = ((params as Json)["update"] as Json)["status"];
          if (status === "completed" || status === "failed") afterResult = true;
        }
        if (event.type === "text_delta" && event.text) {
          if (afterResult) resultBoundary = reply.length;
          afterResult = false;
          reply += event.text;
          request.onOutput?.(event.text);
        }
        if (event.type === "tool_call" && event.tool) {
          request.onActivity?.({ label: `using ${event.tool}`, at: new Date().toISOString() });
        }
      }
    });

    try {
      if (request.onProcessSpawn && child.pid !== undefined) await request.onProcessSpawn(child.pid, processGroup);
      if (this.aborted) throw new Error("Stopped by operator");
      await connection.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } }
      });

      const sessionParams: Json = { cwd: request.cwd, mcpServers: missionControlMcpServers(request, ticket) };
      if (request.sessionId) {
        this.sessionId = request.sessionId;
        await connection.request("session/load", { ...sessionParams, sessionId: request.sessionId });
      } else {
        const created = (await connection.request("session/new", sessionParams)) as { sessionId?: string };
        this.sessionId = created?.sessionId;
      }
      if (this.sessionId) request.onSessionId?.(this.sessionId);

      const result = (await connection.request("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text: request.prompt }]
      })) as { stopReason?: string };

      connection.close();
      if (permissionFailure) throw new Error(permissionFailure);
      // ACP tool results can interrupt a single message. Never promote a suffix to approval.
      if (resultBoundary) {
        const suffix = structuredReply(reply.slice(resultBoundary));
        if (suffix && (tryJson(suffix) as Json)["decision"] === "request_changes") reply = suffix;
        else throw new Error("Ambiguous reviewer response across a tool result.");
      }
      return this.buildResult(reply, result?.stopReason, fullCommand, stderr);
    } catch (err) {
      connection.close();
      const reason = permissionFailure ?? (this.aborted ? "Stopped by operator" : formatAcpError(err));
      return {
        reply: reply.trim(),
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        exitCode: 1,
        command: fullCommand,
        blockedReason: reason,
        rawLog: stderr
      };
    } finally {
      if (request.onProcessSpawn || this.aborted) {
        const timer = setTimeout(() => signalProvider(child, processGroup, "SIGKILL"), 2000);
        timer.unref();
        try {
          await exited;
          if (processGroup) signalProvider(child, processGroup, "SIGKILL");
        } finally {
          clearTimeout(timer);
        }
      }
      this.child = null;
      this.connection = null;
    }
  }

  private buildResult(
    reply: string,
    stopReason: string | undefined,
    command: string,
    stderr: string
  ): AgentTurnResult {
    const ok = stopReason === "end_turn" && !this.aborted;
    const blockedReason = ok
      ? undefined
      : this.aborted
      ? "Stopped by operator"
      : `${this.tool.displayName} stopped: ${stopReason ?? "unknown"}`;
    return {
      reply: reply.trim(),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      exitCode: ok ? 0 : 1,
      command,
      ...(blockedReason !== undefined ? { blockedReason } : {}),
      rawLog: stderr ? `[stderr]\n${stderr}` : ""
    };
  }

  private registerClientHandlers(
    connection: AcpConnection,
    cwd: string,
    planMode: boolean,
    onUnsafePermission: () => void,
    onDenied?: (tool: string) => void
  ): void {
    connection.setRequestHandler("session/request_permission", (params) => {
      // ACP semantics (schema v1): the `cancelled` outcome means the entire
      // prompt turn was cancelled, and a client MUST only send it in response
      // to its own session/cancel. Using it to *deny* a tool makes the agent
      // abandon the turn ("Tool uses were interrupted") and report `refusal`.
      // So denials must SELECT a reject option instead, which lets the agent
      // record the rejection and keep planning.
      if (this.aborted) return { outcome: { outcome: "cancelled" } };

      // Plan mode is read-only, not no-tools: scoping turns must still call the
      // harness read tools (read_skill, project_memory_read, ...) and inspect the repo.
      // Unknown tools are unsafe in read-only turns unless their identity is known to be read-only.
      const decision = planMode && !isKnownReadToolCall(params) ? "reject" : "allow";
      const title = (params["toolCall"] as Json | undefined)?.["title"];
      const name = missionTool(title);
      const optionId = pickOption(params, decision, Boolean(onDenied));
      if (name && (decision === "reject" || !optionId)) onDenied?.(name);
      if (optionId) return { outcome: { outcome: "selected", optionId } };
      if (decision === "reject") {
        onUnsafePermission();
        return { outcome: { outcome: "cancelled" } };
      }
      const fallback = pickOption(params, "reject");
      return fallback
        ? { outcome: { outcome: "selected", optionId: fallback } }
        : { outcome: { outcome: "cancelled" } };
    });

    connection.setRequestHandler("fs/read_text_file", async (params) => {
      const filePath = resolveWithin(cwd, params["path"]);
      const content = await readFile(filePath, "utf8");
      return { content };
    });

    connection.setRequestHandler("fs/write_text_file", async (params) => {
      if (planMode) throw new Error("Writes are not permitted in plan mode");
      const filePath = resolveWithin(cwd, params["path"]);
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, String(params["content"] ?? ""), "utf8");
      return {};
    });
  }
}

function formatAcpError(err: unknown): string {
  if (err instanceof AcpResponseError) {
    const detail = typeof err.data === "string" ? err.data.trim() : "";
    if (detail && detail !== err.message) return `${err.message}: ${detail}`;
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Resolve a file path and reject lexical or symlink escapes from the turn's working dir. */
function resolveWithin(cwd: string, rawPath: unknown): string {
  if (typeof rawPath !== "string" || !rawPath) throw new Error("path is required");
  const resolved = containedPath(cwd, rawPath);
  if (!resolved) throw new Error(`Path is outside the workspace: ${rawPath}`);
  return resolved;
}

/** Only explicitly read-only ACP tool calls may proceed in a read-only turn. */
function isKnownReadToolCall(params: Record<string, unknown>): boolean {
  const toolCall = params["toolCall"];
  if (!toolCall || typeof toolCall !== "object") return false;
  const details = toolCall as Record<string, unknown>;
  const kind = typeof details["kind"] === "string" ? details["kind"].toLowerCase() : undefined;
  if (kind && MUTATING_KINDS.has(kind)) return false;
  const title = typeof details["title"] === "string" ? details["title"].trim().toLowerCase() : "";
  const scoped = missionTool(title);
  if (scoped) return isReadTool(scoped);
  return kind === "read" || isReadTool(title);
}

const MUTATING_KINDS = new Set(["edit", "delete", "move", "execute"]);

/**
 * Select a permission option by intent. Prefers a one-time choice over a
 * persistent one so we never silently teach the agent to "always" do something.
 */
function pickOption(params: Record<string, unknown>, intent: "allow" | "reject", onceOnly = false): string | undefined {
  const options = params["options"];
  if (!Array.isArray(options)) return undefined;
  if (onceOnly && intent === "allow") {
    const once = options.find(option => hasOptionKind(option, "allow_once")) as Json | undefined;
    return typeof once?.["optionId"] === "string" ? once["optionId"] : undefined;
  }
  const order = intent === "allow" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  const match =
    order.map((kind) => options.find((opt) => hasOptionKind(opt, kind))).find(Boolean) ??
    options.find((opt) => hasOptionKind(opt, undefined, intent));
  if (match && typeof match === "object") {
    const id = (match as Record<string, unknown>)["optionId"];
    if (typeof id === "string") return id;
  }
  return undefined;
}

function hasOptionKind(option: unknown, kind?: string, prefix?: string): boolean {
  if (!option || typeof option !== "object") return false;
  const optionKind = (option as Record<string, unknown>)["kind"];
  if (typeof optionKind !== "string") return false;
  if (kind) return optionKind === kind;
  if (prefix) return optionKind.startsWith(prefix);
  return false;
}

function missionControlMcpServers(request: AgentTurnRequest, ticket: string | undefined): Json[] {
  if (!request.harnessRoot || !request.runId) return [];
  const { command, args } = resolveMissionControlLauncher();
  const projectId = request.task.projectId;
  return [
    {
      name: "mission-control",
      command,
      args,
      env: [
        { name: "HARNESS_ROOT", value: request.harnessRoot },
        ...(request.task.source === "autonomy" && request.mode === "plan" ? [{ name: "HARNESS_UNATTENDED", value: "1" }] : []),
        { name: "HARNESS_RUN_ID", value: request.runId },
        ...(ticket ? [{ name: "HARNESS_PROJECT_SESSION", value: ticket }] : []),
        ...(projectId ? [{ name: "HARNESS_PROJECT_ID", value: projectId }] : [])
      ]
    }
  ];
}
