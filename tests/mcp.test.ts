import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import { openProjectSession } from "../src/mcp/project-session.ts";
import { executeProjectOperation } from "../src/memory/project-operations.ts";
import { withProjectNotes } from "../src/memory/project-store.ts";
import { retiredName, retiredLaunch } from "./helpers/retired-client.ts";
import { enroll } from "./helpers/mcp-project-fixture.ts";

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn()
}));

vi.mock("node:child_process", async (importOriginal) => {
  const { promisify } = await import("node:util");
  const actual = await importOriginal<typeof import("node:child_process")>();
  Object.defineProperty(execFileMock, promisify.custom, {
    value: (
      file: string,
      args: readonly string[] | null | undefined,
      options: object
    ) =>
      new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFileMock(
          file,
          args ?? [],
          options,
          (error: Error | null, stdout?: string | Buffer, stderr?: string | Buffer) => {
            if (error) {
              reject(error);
              return;
            }
            resolve({
              stdout: typeof stdout === "string" ? stdout : stdout?.toString() ?? "",
              stderr: typeof stderr === "string" ? stderr : stderr?.toString() ?? ""
            });
          }
        );
      }),
    configurable: true
  });
  return {
    ...actual,
    execFile: execFileMock,
    spawn: actual.spawn
  };
});

vi.mock("../src/core/agents/resolver.ts", () => ({
  resolveCommandBinary: vi.fn(() => "/usr/local/bin/agent")
}));

function toolFor(adapter: "codex" | "claude" | "grok") {
  return builtinAgentConfigBundle().tools.find((tool) => tool.adapter === adapter)!;
}

interface JsonRpcMessage {
  jsonrpc: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

function parseToolText(result: unknown): unknown {
  const content = (result as { content?: Array<{ type: string; text: string }> })?.content;
  const text = content?.[0]?.text;
  return text ? JSON.parse(text) : result;
}

function execCmdArgs(args: unknown[]): string[] {
  return args.find((arg): arg is string[] => Array.isArray(arg) && arg.includes("mcp")) ?? [];
}

async function mcpRequest(
  proc: ChildProcessWithoutNullStreams,
  request: Record<string, unknown>,
  timeoutMs = 8_000
): Promise<JsonRpcMessage> {
  const id = request['id'] ?? 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP request timed out")), timeoutMs);
    const rl = createInterface({ input: proc.stdout });
    const onLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as JsonRpcMessage;
        if (msg.id === id) {
          clearTimeout(timer);
          rl.off("line", onLine);
          resolve(msg);
        }
      } catch {
        /* wait for a complete JSON-RPC line */
      }
    };
    rl.on("line", onLine);
    proc.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

describe("mcp launcher", { concurrent: false }, () => {
  let harnessRoot: string;

  beforeEach(async () => {
    harnessRoot = await mkdtemp(path.join(tmpdir(), "harness-mcp-"));
    await ensureHarnessRepository(harnessRoot);
    execFileMock.mockReset();
  });

  afterEach(async () => {
    await rm(harnessRoot, { recursive: true, force: true });
  });

  it("resolveMissionControlLauncher points at mission-control-server via tsx or node --import", async () => {
    const { resolveMissionControlLauncher } = await import("../src/mcp/launcher.ts");
    const launch = resolveMissionControlLauncher();
    const serverArg = launch.args[launch.args.length - 1];

    expect(serverArg).toMatch(/mission-control-server\.(ts|js)$/);
    if (launch.command.includes("tsx")) {
      expect(launch.args).toHaveLength(1);
    } else {
      expect([process.execPath, launch.command]).toContain(launch.command);
    }
  });

  it("grokMcpArgFlags wraps node flags as --args=...", async () => {
    const { grokMcpArgFlags } = await import("../src/mcp/launcher.ts");
    expect(grokMcpArgFlags(["--import", "tsx", "/tmp/mission-control-server.ts"])).toEqual([
      "--args=--import",
      "--args",
      "tsx",
      "--args",
      "/tmp/mission-control-server.ts"
    ]);
  });

  it("grokMcpEntryMatchesHarness requires command, args, and HARNESS_ROOT alignment", async () => {
    const { grokMcpEntryMatchesHarness, resolveMissionControlLauncher } = await import("../src/mcp/launcher.ts");
    const launch = resolveMissionControlLauncher();

    expect(
      grokMcpEntryMatchesHarness(
        { name: "mission-control", command: launch.command, args: launch.args, env: { HARNESS_ROOT: harnessRoot } },
        harnessRoot
      )
    ).toBe(true);

    expect(
      grokMcpEntryMatchesHarness(
        { name: "mission-control", command: launch.command, args: launch.args, env: { HARNESS_ROOT: "/other" } },
        harnessRoot
      )
    ).toBe(false);
  });

  it("writeMcpConfig emits codex TOML overrides and env", async () => {
    const { writeMcpConfig, resolveMissionControlLauncher } = await import("../src/mcp/launcher.ts");
    const launch = resolveMissionControlLauncher();
    const result = await writeMcpConfig({
      tool: toolFor("codex"),
      harnessRoot,
      runId: "run-1",
      runDir: path.join(harnessRoot, "data", "runs", "run-1")
    });

    expect(result.env).toEqual({ HARNESS_ROOT: harnessRoot, HARNESS_RUN_ID: "run-1" });
    expect(result.cliArgs[0]).toBe("-c");
    expect(result.cliArgs[1]).toBe(`mcp_servers.mission-control.command=${JSON.stringify(launch.command)}`);
    expect(result.cliArgs[3]).toBe(
      `mcp_servers.mission-control.args=[${[...launch.args, harnessRoot, "run-1"].map((arg) => JSON.stringify(arg)).join(", ")}]`
    );
  });

  it("writeMcpConfig writes claude mcp-config.json under the run dir", async () => {
    const { writeMcpConfig, resolveMissionControlLauncher } = await import("../src/mcp/launcher.ts");
    const launch = resolveMissionControlLauncher();
    const runDir = path.join(harnessRoot, "data", "runs", "run-claude");
    const result = await writeMcpConfig({
      tool: toolFor("claude"),
      harnessRoot,
      runId: "run-claude",
      runDir
    });

    const configPath = path.join(runDir, "mcp-config.json");
    expect(result.configPath).toBe(configPath);
    expect(result.cliArgs).toEqual(["--mcp-config", configPath]);
    expect(result.env).toEqual({ HARNESS_ROOT: harnessRoot, HARNESS_RUN_ID: "run-claude" });

    const config = JSON.parse(await readFile(configPath, "utf8"));
    expect(config.mcpServers["mission-control"]).toEqual({
      command: launch.command,
      args: launch.args,
      env: { HARNESS_ROOT: harnessRoot, HARNESS_RUN_ID: "run-claude" }
    });
  });

  it("writeMcpConfig for grok delegates to ensureGrokMcp and returns env only", async () => {
    const { writeMcpConfig, resolveMissionControlLauncher } = await import("../src/mcp/launcher.ts");
    const launch = resolveMissionControlLauncher();

    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[args.length - 1] as (err: Error | null, stdout?: string, stderr?: string) => void;
      const cmdArgs = execCmdArgs(args);
      if (cmdArgs.includes("list")) {
        callback(
          null,
          JSON.stringify([
            {
              name: "mission-control",
              command: launch.command,
              args: launch.args,
              env: { HARNESS_ROOT: harnessRoot }
            }
          ]),
          ""
        );
        return;
      }
      callback(new Error("unexpected execFile call"), "", "");
    });

    const result = await writeMcpConfig({
      tool: toolFor("grok"),
      harnessRoot,
      runId: "run-grok",
      runDir: path.join(harnessRoot, "data", "runs", "run-grok")
    });

    expect(result.cliArgs).toEqual([]);
    expect(result.env).toEqual({ HARNESS_ROOT: harnessRoot, HARNESS_RUN_ID: "run-grok" });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect((execFileMock.mock.calls[0]?.[1] as string[] | undefined) ?? []).toContain("list");
  });

  it.each([{}, { enabled: true, scope: "user" }])("reuses a matching Grok registration %j", async (metadata) => {
    const { ensureGrokMcp, resolveMissionControlLauncher } = await import("../src/mcp/launcher.ts");
    const launch = resolveMissionControlLauncher();

    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[args.length - 1] as (err: Error | null, stdout?: string, stderr?: string) => void;
      const cmdArgs = execCmdArgs(args);
      if (cmdArgs.includes("list")) {
        callback(
          null,
          JSON.stringify([
            {
              ...metadata,
              name: "mission-control",
              command: launch.command,
              args: launch.args,
              env: { HARNESS_ROOT: harnessRoot }
            }
          ]),
          ""
        );
        return;
      }
      callback(new Error("mcp add should not run"), "", "");
    });

    await ensureGrokMcp(harnessRoot, "agent");
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execCmdArgs(execFileMock.mock.calls[0] ?? [])).toContain("list");
  });

  it("does not mutate an uncertain, conflicting or retired global registry", async () => {
    const { ensureGrokMcp, resolveMissionControlLauncher } = await import("../src/mcp/launcher.ts");
    const launch = resolveMissionControlLauncher();
    const env = { HARNESS_ROOT: harnessRoot };
    const entry = { name: "mission-control", ...launch, env };
    for (const stdout of [
      "invalid", "null", '{"servers":null}', '[{}]', '{"mcpServers":{"mission-control":{}}}',
      '{"mission-control":{},"mission-control":{}}',
      JSON.stringify([entry, entry]),
      JSON.stringify([{ name: retiredName, ...retiredLaunch({ command: process.execPath, args: ["/prior/dist/mission-control-server.js"] }), env }]),
      JSON.stringify([{ ...entry, scope: "user", enabled: false }]),
      JSON.stringify([{ ...entry, scope: "project", enabled: true }]),
      JSON.stringify([{ ...entry, scope: "user", enabled: true, blocked_reason: "disabled" }]),
      JSON.stringify([{ name: "other", ...retiredLaunch(launch), env }]),
      JSON.stringify([{ name: "other", ...launch, env }]),
      JSON.stringify([{ name: "other", command: "" }]),
      JSON.stringify([{ ...entry, command: "external" }]),
      JSON.stringify([{ ...entry, env: { ...env, HARNESS_RUN_ID: "stale" } }]),
      JSON.stringify([{ ...entry, args: [...entry.args, "extra"] }]),
      JSON.stringify({ "mission-control": { ...entry, name: "other" } }),
      JSON.stringify([{ name: retiredName, ...retiredLaunch(launch), env }])
    ]) {
      execFileMock.mockReset().mockImplementation((...args: unknown[]) => {
        const callback = args.at(-1) as (error: Error | null, stdout: string) => void;
        callback(null, stdout);
      });
      await expect(ensureGrokMcp(harnessRoot, "agent")).rejects.toThrow();
      expect(execFileMock).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["[]", JSON.stringify({ [retiredName]: { command: "external" } })])(
    "Grok launch adds only the missing mission-control entry to %s", async (registry) => {
      const { writeLaunchExtensions, resolveMissionControlLauncher, grokMcpArgFlags } = await import("../src/mcp/launcher.ts");
      const launch = resolveMissionControlLauncher();
      const addCalls: string[][] = [];

      execFileMock.mockImplementation((...args: unknown[]) => {
        const callback = args[args.length - 1] as (err: Error | null, stdout?: string, stderr?: string) => void;
        const cmdArgs = execCmdArgs(args);
        if (cmdArgs.includes("list")) {
          callback(null, registry, "");
          return;
        }
        if (cmdArgs.includes("add")) {
          addCalls.push(cmdArgs);
          callback(null, "", "");
          return;
        }
        callback(new Error(`unexpected execFile call: ${cmdArgs.join(" ")}`), "", "");
      });

      const result = await writeLaunchExtensions({
        tool: toolFor("grok"), harnessRoot, cwd: harnessRoot, runId: "run-grok",
        runDir: path.join(harnessRoot, "data", "runs", "run-grok"),
        extensions: [], enabledExtensionIds: []
      });
      expect(result.env).toEqual({ HARNESS_ROOT: harnessRoot, HARNESS_RUN_ID: "run-grok" });
      expect(execFileMock.mock.calls.map(execCmdArgs)).toEqual([["mcp", "list", "--json"], addCalls[0]]);
      expect(addCalls).toHaveLength(1);
      expect(addCalls[0]).toEqual([
        "mcp",
        "add",
        "mission-control",
        "--command",
        launch.command,
        ...grokMcpArgFlags(launch.args),
        "--env",
        `HARNESS_ROOT=${harnessRoot}`
      ]);
    }
  );
});

describe("Mission Control MCP server", () => {
  let harnessRoot: string;
  let child: ChildProcessWithoutNullStreams | undefined;
  let session: Awaited<ReturnType<typeof openProjectSession>> | undefined;

  beforeEach(async () => {
    harnessRoot = await mkdtemp(path.join(tmpdir(), "harness-mission-control-server-"));
    await ensureHarnessRepository(harnessRoot);
  });

  afterEach(async () => {
    child?.kill("SIGTERM");
    child = undefined;
    await session?.close();
    session = undefined;
    await rm(harnessRoot, { recursive: true, force: true });
  });

  async function startServer(env: Record<string, string> = {}): Promise<ChildProcessWithoutNullStreams> {
    const { resolveMissionControlLauncher } = await import("../src/mcp/launcher.ts");
    const launch = resolveMissionControlLauncher();
    const proc = spawn(launch.command, launch.args, {
      cwd: path.resolve(path.dirname(launch.args[launch.args.length - 1] ?? ""), "../.."),
      env: {
        ...process.env,
        HARNESS_ROOT: harnessRoot,
        HARNESS_RUN_ID: "mcp-test-run",
        ...env
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    child = proc;
    return proc;
  }

  it("initialize and tools/list expose the expected project tools", async () => {
    const proc = await startServer();

    const init = await mcpRequest(proc, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" }
      }
    });
    expect(init.error).toBeUndefined();
    expect((init.result as { serverInfo?: { name: string } })?.serverInfo?.name).toBe("mission-control");

    const listed = await mcpRequest(proc, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = ((listed.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "project_memory_search",
        "project_memory_list",
        "list_hooks",
        "propose_skill",
        "list_skills"
      ])
    );
  });


  it("list_hooks returns an empty array when hooks.yml is absent", async () => {
    const proc = await startServer();
    await mcpRequest(proc, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

    const response = await mcpRequest(proc, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_hooks", arguments: {} }
    });

    expect(response.error).toBeUndefined();
    expect(parseToolText(response.result)).toEqual([]);
  });

  async function projectServer(populate: boolean) {
    const runId = "mcp-test-run";
    const gateway = await enroll(harnessRoot, "proj-gateway");
    if (populate) {
      const dashboard = await enroll(harnessRoot, "proj-dashboard");
      for (const [store, title] of [[gateway, "Gateway"], [dashboard, "Dashboard"]] as const) {
        await withProjectNotes(store, notes => {
          const content = title + " plans the orchard delivery";
          executeProjectOperation(notes, store.scope, runId, "project_memory_capture", {
            slug: "overview", title, type: "project", tags: ["delivery"], content, rationale: ""
          }, Date.now());
          notes.setMetadata("project-evidence", JSON.stringify([
            { id: "task:overview", sourceType: "task", title, content }
          ]));
        });
      }
    }
    session = await openProjectSession({ root: harnessRoot, runId, store: gateway, current: async () => gateway });
    const proc = await startServer(session.env);
    await mcpRequest(proc, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    return proc;
  }

  it("lists no notes for a new enrolled project", async () => {
    const response = await mcpRequest(await projectServer(false), {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "project_memory_list", arguments: {} }
    });
    expect(response.error).toBeUndefined();
    expect(parseToolText(response.result)).toEqual([]);
  });

  it.each(["project_memory_search", "project_evidence_search"])(
    "%s searches only the enrolled project even with identical aliases and content", async name => {
      const proc = await projectServer(true);
      const response = await mcpRequest(proc, {
        jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { query: "orchard delivery" } }
      });
      expect(response.error).toBeUndefined();
      const hits = parseToolText(response.result);
      expect(hits).toEqual([expect.objectContaining({ title: "Gateway", projectId: "proj-gateway", id: expect.any(String) })]);
      expect(JSON.stringify(hits)).not.toContain("Dashboard");
      expect(JSON.stringify(hits)).not.toContain("proj-dashboard");
    }
  );

  it("returns JSON-RPC errors for unknown tools and invalid propose_skill names", async () => {
    const proc = await startServer();
    await mcpRequest(proc, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

    const unknown = await mcpRequest(proc, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "definitely_not_a_tool", arguments: {} }
    });
    expect(unknown.error?.message).toContain("Unknown tool");

    const invalidSkill = await mcpRequest(proc, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "propose_skill",
        arguments: {
          name: "Bad Name!",
          description: "bad",
          body: "bad",
          rationale: "bad"
        }
      }
    });
    expect(invalidSkill.error?.message).toContain("lowercase-dash");
  });
});

