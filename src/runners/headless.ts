import { missionControlEnvironment } from "../mcp/launcher-mission-control.ts";
import type { IsolationPolicy } from "../core/agents/isolation/policy.ts";
import { assertSafeGit, taskIsolation } from "../core/agents/isolation/boundary.ts";
import { prepareIsolation } from "../core/agents/isolation/runtime.ts";
import { runWithJobReads } from "./job-reads.ts";
import { turnEnvironment, withTurnSession } from "./project-session.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { extractSessionIdFromStreamEvent, parseAgentOutput } from "../core/agents/output.ts";
import { inferAgentFailureReason } from "../core/agents/provider-failure.ts";
import { writeLaunchExtensions } from "../mcp/launcher.ts";
import type { ToolId, EffortLevel } from "../core/types.ts";
import type { AgentToolConfig, ModelPoolConfig } from "../core/agents/config/types.ts";
import { signalProvider } from "./provider-process.ts";
import { buildLaunchArgs } from "./adapter.ts";
import type { AgentRunner, AgentTurnRequest, AgentTurnResult } from "./types.ts";
import { describeAgentEvent } from "./activity-map.ts";
import { runEventsFromStreamEvent } from "../core/runs/normalize-events.ts";
import type { RunEventInput } from "../core/runs/events.ts";
import { probeAgentRuntime } from "../core/agents/runtime/probe.ts";
import { resolveAgentLaunchPlan } from "../core/agents/runtime/launch.ts";
import {
  checkPromptBudget,
  deliverPrompt,
  promptTransportForLaunch,
  streamJsonUserMessage
} from "../core/agents/runtime/prompt-transport.ts";

export { streamJsonUserMessage } from "../core/agents/runtime/prompt-transport.ts";

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Format the spawn notice for an agent turn. The label (when set by the caller,
 * e.g. "quality-gate", "quickstarts") disambiguates concurrent turns whose
 * command lines are otherwise identical — the prompt travels over stdin, so two
 * different features spawn the agent with the same argv. The turn number
 * surfaces retries within one generation.
 */
export function formatSpawnNotice(
  agent: string,
  turnNumber: number,
  label: string | undefined,
  fullCommand: string
): string {
  const tag = label ? `(${label}, turn ${turnNumber})` : `(turn ${turnNumber})`;
  return `[${agent}] spawning ${tag}: ${fullCommand}`;
}

/** Explicit tool + model pool the runner should launch. */
export interface RunnerLaunchContext {
  tool: AgentToolConfig;
  pool: ModelPoolConfig;
}

/**
 * Headless agent runner. We never attach a TTY: the agent runs as a regular
 * child process with stdin/stdout/stderr piped, then exits when its turn is done.
 *
 * The runner is fully driven by the agent config (tool + model pool); there is
 * no implicit fallback to a bundled definition.
 */
export class HeadlessAgentRunner implements AgentRunner {
  agent: ToolId;
  private tool: AgentToolConfig;
  private pool: ModelPoolConfig;
  private current: ChildProcessWithoutNullStreams | null = null;
  private aborted = false;
  private preparing: AbortController | undefined;
  private trackedProcessGroup = false;
  /** True when this runner's agent can accept operator messages mid-turn. */
  private readonly live: boolean;
  /** True while a live turn's stdin is open and accepting messages. */
  private liveStdinOpen = false;
  /** onEvent sink for the active turn, used to surface operator messages. */
  private currentOnEvent: ((event: RunEventInput) => void) | undefined = undefined;

  private readonly reviewer: boolean;

  constructor(agent: ToolId, launch: RunnerLaunchContext, reviewer = false) {
    this.reviewer = reviewer;
    this.agent = agent;
    this.tool = launch.tool;
    this.pool = launch.pool;
    this.live = Boolean(launch.tool.cli.midTurnInput);
  }

  /** Capability hint for runner selection / routing (see LiveAgentRunner). */
  get supportsMidTurnInput(): boolean {
    return this.live;
  }

  /**
   * Deliver an operator message into a live turn's stdin. No-op unless a live
   * (stream-json input) turn is currently running with an open stdin.
   */
  sendOperatorMessage(text: string): boolean {
    return this.writeOperatorMessage(text);
  }

  sendTrackedOperatorMessage(text: string): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.writeOperatorMessage(text, resolve)) resolve(false);
    });
  }

  private writeOperatorMessage(text: string, sent?: (accepted: boolean) => void): boolean {
    const child = this.current;
    if (!child || !this.liveStdinOpen || !child.stdin.writable) return false;
    try {
      const onEvent = this.currentOnEvent;
      child.stdin.write(streamJsonUserMessage(text), "utf8", (error) => {
        sent?.(!error);
        if (!error) onEvent?.({ type: "operator_message", text });
      });
      return true;
    } catch {
      // Process may have exited between the check and the write.
      return false;
    }
  }

  abort(): void {
    this.aborted = true;
    this.preparing?.abort();
    const child = this.current;
    if (!child) return;
    try {
      const group = this.trackedProcessGroup;
      signalProvider(child, group, "SIGTERM");
      // Hard cap: if it doesn't go away in 2s, SIGKILL.
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { signalProvider(child, group, "SIGKILL"); } catch { /* process already exited */ }
        }
      }, 2000).unref();
    } catch {
      /* ignore */
    }
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    this.aborted = false;
    const policy = request.harnessRoot ? await taskIsolation(request.harnessRoot, request.task.projectId, request.task.id) : undefined;
    if (policy) await assertSafeGit(request.cwd);
    if (policy) return this.launchIsolated(request, policy.policy);
    return withTurnSession(request, this.agent, this.reviewer, ticket => {
      if (request.mode === "plan" && request.task.source === "autonomy" &&
          (this.tool.adapter === "grok" || this.tool.adapter === "generic")) {
        return runWithJobReads(request, ticket, turn => this.launchTurn(turn, undefined, true));
      }
      return this.launchTurn(request, ticket);
    });
  }

  private async launchIsolated(request: AgentTurnRequest, policy: IsolationPolicy): Promise<AgentTurnResult> {
    let prepared: Awaited<ReturnType<typeof prepareIsolation>> | undefined;
    try {
      if (this.aborted) throw Error("Stopped by operator");
      this.preparing = new AbortController();
      const readOnly = this.reviewer || request.mode === "plan" || request.mode === "classify";
      prepared = await prepareIsolation(policy, request.cwd, [this.tool.command], this.pool.modelEnv, this.preparing.signal, readOnly);
      this.preparing = undefined;
      const result = await this.launchTurn({ ...request, prompt: request.prompt +
        "\n\nLeave all changes unstaged. Do not commit, stage, or modify Git metadata. Mission Control commits the validated workspace files." },
      undefined, false, prepared);
      await prepared.verify();
      return result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Isolation could not be initialized.";
      return { reply: "", exitCode: 1, command: "docker", blockedReason: reason, rawLog: reason };
    } finally { this.preparing = undefined; await prepared?.cleanup(); }
  }

  private async launchTurn(request: AgentTurnRequest, ticket: string | undefined, hostReads = false,
    isolated?: Awaited<ReturnType<typeof prepareIsolation>>): Promise<AgentTurnResult> {
    const processGroup = Boolean(request.onProcessSpawn) && process.platform !== "win32";
    this.trackedProcessGroup = processGroup;
    const probe = isolated ? { capabilities: {} } : await probeAgentRuntime(this.tool, { cwd: request.cwd });
    let launch;
    try {
      launch = this.buildLaunch(isolated ? { ...request, cwd: "/workspace", task: { ...request.task, targets: [] } } : request, probe.capabilities);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { reply: "", exitCode: 1, command: this.tool.command, blockedReason: reason, rawLog: reason };
    }
    const promptBudgetError = checkPromptBudget(this.tool, request.prompt);
    if (promptBudgetError) {
      return {
        reply: "",
        exitCode: 1,
        command: this.tool.command,
        blockedReason: promptBudgetError.message,
        rawLog: promptBudgetError.message
      };
    }
    const baseArgs = launch.args;

    let extraEnv: Record<string, string> = {};
    let prefixArgs: string[] = [];
    const needsMcp = !isolated && Boolean(request.harnessRoot && request.runId && request.runDir);
    if (needsMcp && hostReads) {
      // A client may already have a persistent Mission Control registration.
      extraEnv = missionControlEnvironment({
        harnessRoot: request.harnessRoot!, runId: request.runId!, unattended: true,
        ...(request.task.projectId ? { projectId: request.task.projectId } : {})
      });
    } else if (needsMcp) {
      const projectId = request.task.projectId;
      const mcp = await writeLaunchExtensions({
        tool: this.tool,
        unattended: request.task.source === "autonomy" && request.mode === "plan",
        harnessRoot: request.harnessRoot!,
        runId: request.runId!,
        runDir: request.runDir!,
        cwd: request.cwd,
        extensions: request.extensionEntries ?? [],
        enabledExtensionIds: request.enabledExtensionIds ?? [],
        ...(projectId ? { projectId } : {})
      });
      extraEnv = mcp.env;
      prefixArgs = mcp.cliArgs;
    }
    const args = [...prefixArgs, ...baseArgs];
    const plan = isolated ? { available: true, command: isolated.command, env: isolated.env, diagnostics: [] } :
      await resolveAgentLaunchPlan(this.tool, this.pool, {
      cwd: request.cwd,
      args,
      env: { ...launch.env, ...extraEnv }
    });
    const spawnArgs = isolated ? [...isolated.args, ...args] : args;
    // Docker options precede the image; agent arguments must follow its command.
    const fullCommand = isolated ? "docker (isolated execution)" : hostReads ? plan.command : [plan.command, ...args].join(" ");
    if (!plan.available || this.aborted) {
      const reason = this.aborted ? "Stopped by operator" : plan.diagnostics[0]?.message ?? `Failed to resolve ${this.agent}`;
      return { reply: "", exitCode: 1, command: fullCommand, blockedReason: reason, rawLog: reason };
    }

    return new Promise<AgentTurnResult>((resolve) => {
      const child = spawn(plan.command, spawnArgs, {
        cwd: isolated ? undefined : request.cwd,
        env: turnEnvironment(plan.env, ticket),
        stdio: ["pipe", "pipe", "pipe"],
        detached: processGroup
      });
      this.current = child;
      const live = launch.inputStreamJson === true;
      const promptPlan = promptTransportForLaunch(this.tool, launch);
      this.currentOnEvent = request.onEvent;
      child.stdin.on("error", () => { this.liveStdinOpen = false; });
      const endLiveStdin = (): void => {
        if (this.liveStdinOpen && child.stdin.writable) {
          try { child.stdin.end(); } catch { /* ignore */ }
        }
        this.liveStdinOpen = false;
      };
      console.log(formatSpawnNotice(this.agent, request.turnNumber, request.label, fullCommand));

      let stdout = "";
      let stderr = "";
      let lineBuffer = "";
      let startFailure: string | undefined;

      const emitActivity = (label: string): void => {
        request.onActivity?.({ label, at: nowIso() });
      };
      // Process newline-delimited JSON events as they stream in so we can drive
      // a real heartbeat. Holds the trailing partial line until its newline.
      const consume = (chunk: string): void => {
        lineBuffer += chunk;
        let newlineIndex = lineBuffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const line = lineBuffer.slice(0, newlineIndex).trim();
          lineBuffer = lineBuffer.slice(newlineIndex + 1);
          if (line) {
            // In live mode, the terminal result ends the turn: close stdin so
            // the process can exit (resolve happens on "close").
            if (live) {
              const evt = tryJson(line);
              if (isTerminalResultEvent(evt)) endLiveStdin();
            }
            // Commit Pi session identity with its route and pool only after a successful exit.
            processAgentStreamLine(line, this.tool.adapter === "pi" ? "pi" : this.agent, {
              ...(this.tool.adapter !== "pi" && request.onSessionId !== undefined ? { onSessionId: request.onSessionId } : {}),
              ...(request.onEvent !== undefined ? { onEvent: request.onEvent } : {}),
              onActivity: emitActivity
            });
          }
          newlineIndex = lineBuffer.indexOf("\n");
        }
      };

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        request.onOutput?.(chunk);
        consume(chunk);
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        request.onOutput?.(chunk);
        process.stderr.write(chunk);
      });

      child.on("error", (err) => {
        this.current = null;
        resolve({
          reply: "",
          exitCode: 1,
          command: fullCommand,
          blockedReason: `Failed to start ${this.agent}: ${err.message}`,
          rawLog: `${stdout}\n${stderr}`
        });
      });

      child.on("close", (exitCode) => {
        if (processGroup) signalProvider(child, processGroup, "SIGKILL");
        this.current = null;
        this.liveStdinOpen = false;
        this.currentOnEvent = undefined;
        const parsed = this.parseOutput(stdout, stderr);
        const pi = this.tool.adapter === "pi";
        const mismatch = pi && request.sessionId && parsed.sessionId !== request.sessionId;
        const failure = parsed.errorReason ?? (mismatch ? "Pi did not resume the requested session." : undefined);
        const invalid = pi && (this.aborted || failure) && exitCode === 0;
        const code = !startFailure && !invalid && typeof exitCode === "number" ? exitCode : 1;
        const blockedReason = startFailure ?? (this.aborted
          ? "Stopped by operator"
          : code === 0
          ? undefined
          : failure ?? `${this.agent} exited with code ${code}`);

        if (code !== 0) {
          console.error(`[${this.agent}] exited ${code}: ${blockedReason}`);
        } else {
          console.log(`[${this.agent}] exited 0 (${(stdout.length / 1024).toFixed(1)} KB output)`);
        }

        const failedPi = pi && code !== 0;
        const sessionId = failedPi ? undefined : parsed.sessionId ?? request.sessionId;
        resolve({
          reply: failedPi ? "" : parsed.reply,
          ...(sessionId !== undefined ? { sessionId } : {}),
          exitCode: code,
          command: fullCommand,
          ...(blockedReason !== undefined ? { blockedReason } : {}),
          rawLog: stdout + (stderr ? `\n[stderr]\n${stderr}` : "")
        });
      });

      async function persistProvider(): Promise<void> {
        if (child.pid !== undefined && request.onProcessSpawn) await request.onProcessSpawn(child.pid, processGroup);
      }
      void persistProvider().then(() => {
        if (this.aborted || this.current !== child) return;
        if (live) {
          this.liveStdinOpen = true;
          deliverPrompt(child.stdin, { ...promptPlan, keepOpen: true }, request.prompt);
        } else {
          deliverPrompt(child.stdin, promptPlan, request.prompt);
        }
      }).catch(() => {
        startFailure = "Unable to initialize the provider input.";
        signalProvider(child, processGroup, "SIGKILL");
      });
    });
  }

  private buildLaunch(request: AgentTurnRequest, runtimeCapabilities: Record<string, boolean> = {}) {
    const effort = this.tool.supportsEffort
      ? (request.task.effort as EffortLevel | undefined)
      : undefined;
    const allowedDirs: string[] = [];
    for (const target of request.task.targets ?? []) {
      const dir = target.kind === "directory" ? target.path : path.dirname(target.path);
      if (dir) allowedDirs.push(dir);
    }
    return buildLaunchArgs(this.tool, this.pool, {
      mode: this.tool.adapter === "pi" && this.reviewer ? "plan" : request.mode ?? "execute",
      prompt: request.prompt,
      cwd: request.cwd,
      allowedDirs,
      ...(effort ? { effort } : {}),
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.live ? { live: true } : {})
    }, runtimeCapabilities);
  }

  /**
   * Best-effort parser for both agents' streamed JSON output.
   *   - claude --output-format stream-json: NDJSON events. The final reply is on
   *     the terminal `{type:"result", result:"..."}` event; session id appears on
   *     every event as `session_id`. We fall back to the last assistant message.
   *   - codex exec --json: NDJSON of events; the assistant's final reply is the
   *     last `agent_message` event, and the session id appears in
   *     `session_configured` / `session.created` style events.
   *
   * If parsing fails, fall back to raw stdout so the operator at least sees
   * what came back.
   */
  private parseOutput(stdout: string, stderr: string): { reply: string; sessionId?: string; errorReason?: string } {
    const parsed = parseAgentOutput(stdout, this.tool.adapter === "pi" ? "pi" : this.agent, { reviewer: this.reviewer });
    if (this.tool.adapter === "pi" && !parsed.errorReason) return parsed;
    const hasStructuredReply = parsed.reply !== stdout.trim();
    // A structured error event from the agent (codex turn.failed / grok
    // type:error) is the authoritative failure reason; fall back to trailing
    // stderr only when the agent printed nothing structured.
    const stderrReason =
      !hasStructuredReply && stderr ? stderr.split(/\r?\n/).slice(-3).join(" ").trim() : undefined;
    const errorReason =
      parsed.errorReason ??
      stderrReason ??
      inferAgentFailureReason(stdout, stderr, this.agent);
    return {
      reply: parsed.reply,
      ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
      ...(errorReason !== undefined ? { errorReason } : {})
    };
  }
}

function tryJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Whether a streamed event marks the end of the agent's turn. */
function isTerminalResultEvent(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const type = (event as Record<string, unknown>)["type"];
  return type === "result" || type === "final";
}

/** Handle one NDJSON line from an agent CLI stdout stream. */
export function processAgentStreamLine(
  line: string,
  agent: ToolId,
  handlers: {
    onSessionId?: (sessionId: string) => void;
    onActivity?: (label: string) => void;
    onEvent?: (event: RunEventInput) => void;
  }
): void {
  const event = tryJson(line.trim());
  if (!event || typeof event !== "object") return;
  const sessionId = extractSessionIdFromStreamEvent(event);
  if (sessionId) handlers.onSessionId?.(sessionId);
  const label = describeAgentEvent(agent, event);
  if (label) handlers.onActivity?.(label);
  if (handlers.onEvent) {
    for (const runEvent of runEventsFromStreamEvent(agent, event)) {
      handlers.onEvent(runEvent);
    }
  }
}
