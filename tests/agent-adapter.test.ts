import { buildInteractiveLaunch } from "../src/terminal/interactive-launch.ts";
import { describe, expect, it } from "vitest";

import { buildLaunchArgs, type LaunchRequest } from "../src/runners/adapter.ts";
import { normalizeModelPool, normalizeTool } from "../src/core/agents/config/normalize.ts";
import {
  agentSessionFromTurn,
  canResumeAgentSession
} from "../src/core/agents/session.ts";
import { builtinAgentConfigBundle } from "../src/core/agents/config/templates.ts";
import type { HarnessTask } from "../src/core/types.ts";

const request: LaunchRequest = { mode: "execute", prompt: "do it", cwd: "/work" };

describe("generic runner adapter", () => {
  it("expands the command template and injects model args + env", () => {
    const tool = normalizeTool({
      id: "kilo-cli",
      command: "kilo",
      adapter: "generic",
      commandTemplate: ["run", "--prompt", "{prompt}", "--model", "{model}", "--dir", "{cwd}"]
    });
    const pool = normalizeModelPool({
      id: "kilo-free",
      toolId: "kilo-cli",
      modelArgs: ["glm-5.1"],
      modelEnv: { ZAI_BASE_URL: "https://api.z.ai" },
      tier: "free",
      capabilities: ["author"]
    });
    const spec = buildLaunchArgs(tool, pool, request);
    expect(spec.args).toEqual(["run", "--prompt", "do it", "--model", "glm-5.1", "--dir", "/work"]);
    expect(spec.env).toEqual({ ZAI_BASE_URL: "https://api.z.ai" });
    // Template consumes {prompt}, so the prompt is not also sent on stdin.
    expect(spec.promptOnStdin).toBe(false);
  });

  it("falls back to stdin and appends model args when the template omits tokens", () => {
    const tool = normalizeTool({
      id: "warp",
      command: "warp",
      adapter: "generic",
      commandTemplate: ["exec"]
    });
    const pool = normalizeModelPool({
      id: "warp-pro",
      toolId: "warp",
      modelArgs: ["--model", "claude-sonnet"],
      tier: "paid",
      capabilities: ["author"]
    });
    const spec = buildLaunchArgs(tool, pool, request);
    expect(spec.args).toEqual(["exec", "--model", "claude-sonnet"]);
    expect(spec.promptOnStdin).toBe(true);
  });

  it("injects read-only permission mode for generic tools in plan mode", () => {
    const tool = normalizeTool({
      id: "kilo-cli",
      command: "kilo",
      adapter: "generic",
      commandTemplate: ["run", "--dangerously-skip-permissions", "--prompt", "{prompt}"],
      cli: { permissionModes: { plan: "plan", execute: "bypassPermissions" } }
    });
    const pool = normalizeModelPool({
      id: "kilo-free",
      toolId: "kilo-cli",
      modelArgs: ["glm-5.1"],
      tier: "free",
      capabilities: ["author"]
    });
    const spec = buildLaunchArgs(tool, pool, { ...request, mode: "plan" });
    expect(spec.args).toEqual(["run", "--prompt", "do it", "glm-5.1", "--permission-mode", "plan"]);
    expect(spec.args).not.toContain("--dangerously-skip-permissions");
  });

  it("refuses generic launch in plan mode when the tool cannot enforce read-only", () => {
    const tool = normalizeTool({
      id: "warp",
      command: "warp",
      adapter: "generic",
      commandTemplate: ["exec"]
    });
    const pool = normalizeModelPool({
      id: "warp-pro",
      toolId: "warp",
      modelArgs: [],
      tier: "paid",
      capabilities: ["author"]
    });
    expect(() => buildLaunchArgs(tool, pool, { ...request, mode: "plan" })).toThrow(
      /cannot enforce read-only plan mode/
    );
  });

  it("fails closed when a generic plan permission mode permits writes", () => {
    const tool = normalizeTool({
      id: "generic-writable",
      command: "generic",
      adapter: "generic",
      commandTemplate: ["run", "{prompt}"],
      cli: { permissionModes: { plan: "workspace-write" } }
    });
    const pool = normalizeModelPool({ id: "model", toolId: tool.id, capabilities: ["author"] });
    expect(() => buildLaunchArgs(tool, pool, { ...request, mode: "plan" })).toThrow(/cannot enforce read-only/);
  });

  it("uses tool-specific read-only templates for different CLI syntaxes", () => {
    const pool = normalizeModelPool({
      id: "read-only-pool",
      toolId: "inspect-a",
      modelArgs: ["model-a"],
      tier: "paid",
      capabilities: ["author"]
    });
    const flagTool = normalizeTool({
      id: "inspect-a",
      command: "inspect-a",
      adapter: "generic",
      commandTemplate: ["run", "{prompt}"],
      readOnlyCommandTemplate: ["check", "--read-only", "{cwd}"]
    });
    expect(buildLaunchArgs(flagTool, pool, { ...request, mode: "plan" }).args).toEqual([
      "check", "--read-only", "/work", "model-a"
    ]);

    const modeTool = normalizeTool({
      id: "inspect-b",
      command: "inspect-b",
      adapter: "generic",
      commandTemplate: ["run", "{prompt}"],
      readOnlyCommandTemplate: ["query", "--permission", "readonly", "{prompt}"]
    });
    const modePool = { ...pool, id: "read-only-mode-pool", toolId: "inspect-b" };
    expect(buildLaunchArgs(modeTool, modePool, { ...request, mode: "plan" }).args).toEqual([
      "query", "--permission", "readonly", "do it", "model-a"
    ]);
  });
});

describe("opencode runner adapter", () => {
  it("emits run subcommand and sends prompt over stdin", () => {
    const bundle = builtinAgentConfigBundle();
    const tool = bundle.tools.find((t) => t.id === "opencode")!;
    const pool = bundle.pools.find((p) => p.id === "opencode-default")!;
    const spec = buildLaunchArgs(tool, pool, request);
    expect(spec.args).toContain("run");
    expect(spec.args).not.toContain("do it");
    expect(spec.args).toContain("--format");
    expect(spec.args).toContain("json");
    expect(spec.args).toContain("--dir");
    expect(spec.args).toContain("/work");
    expect(spec.args).toContain("--dangerously-skip-permissions");
    expect(spec.promptOnStdin).toBe(true);
  });

  it("uses --variant for effort and --dangerously-skip-permissions in execute mode", () => {
    const bundle = builtinAgentConfigBundle();
    const tool = bundle.tools.find((t) => t.id === "opencode")!;
    const pool = bundle.pools.find((p) => p.id === "opencode-default")!;
    const spec = buildLaunchArgs(tool, pool, { ...request, effort: "high" });
    expect(spec.args).toContain("--variant");
    const variantIdx = spec.args.indexOf("--variant");
    expect(spec.args[variantIdx + 1]).toBe("high");
    expect(spec.args).toContain("--dangerously-skip-permissions");
  });

  it("uses --session for resume and does not include prompt", () => {
    const bundle = builtinAgentConfigBundle();
    const tool = bundle.tools.find((t) => t.id === "opencode")!;
    const pool = bundle.pools.find((p) => p.id === "opencode-default")!;
    const spec = buildLaunchArgs(tool, pool, { ...request, sessionId: "sess-42" });
    expect(spec.args).toContain("--session");
    const sessionIdx = spec.args.indexOf("--session");
    expect(spec.args[sessionIdx + 1]).toBe("sess-42");
  });

  it("fails closed with an actionable message when read-only mode has no template", () => {
    const bundle = builtinAgentConfigBundle();
    const tool = bundle.tools.find((t) => t.id === "opencode")!;
    const pool = bundle.pools.find((p) => p.id === "opencode-default")!;

    expect(() => buildLaunchArgs(tool, pool, { ...request, mode: "plan" })).toThrow(
      /OpenCode.*tool\.readOnlyCommandTemplate.*read-only support/i
    );
  });

  it("uses the explicit read-only launch template and strips execute-only flags", () => {
    const bundle = builtinAgentConfigBundle();
    const tool = bundle.tools.find((t) => t.id === "opencode")!;
    const pool = bundle.pools.find((p) => p.id === "opencode-default")!;
    const spec = buildLaunchArgs({
      ...tool, readOnlyCommandTemplate: ["read-only-wrapper", "--dangerously-skip-permissions", "{cwd}"]
    }, pool, { ...request, mode: "plan" });
    expect(spec.args.slice(0, 2)).toEqual(["read-only-wrapper", "/work"]);
    expect(spec.args).not.toContain("--dangerously-skip-permissions");
    expect(spec.args).not.toContain("--variant");
  });
});

describe("claude runner adapter", () => {
  function claudeSpec(mode: LaunchRequest["mode"]) {
    const bundle = builtinAgentConfigBundle();
    const tool = bundle.tools.find((t) => t.id === "claude")!;
    const pool = bundle.pools.find((p) => p.toolId === "claude")!;
    return buildLaunchArgs(tool, pool, { ...request, mode });
  }

  it("uses --permission-mode plan in plan mode", () => {
    const args = claudeSpec("plan").args;
    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  it("classify mode uses default permission (no planning session, not execute)", () => {
    const args = claudeSpec("classify").args;
    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  it("execute mode bypasses permissions", () => {
    const args = claudeSpec("execute").args;
    expect(args).toContain("--dangerously-skip-permissions");
    expect(args).not.toContain("--permission-mode");
  });
});

describe("codex runner adapter", () => {
  it("classify mode reuses the read-only sandbox", () => {
    const bundle = builtinAgentConfigBundle();
    const tool = bundle.tools.find((t) => t.id === "codex")!;
    const pool = bundle.pools.find((p) => p.id === "codex-default")!;
    const spec = buildLaunchArgs(tool, pool, { ...request, mode: "classify" });
    expect(spec.args).toContain("-s");
    expect(spec.args[spec.args.indexOf("-s") + 1]).toBe("read-only");
  });
});

describe("session isolation by tool and model pool", () => {
  function taskWith(agent: string, modelPool?: string): HarnessTask {
    const ts = new Date().toISOString();
    return {
      id: "t1",
      title: "t",
      description: "d",
      agent,
      source: "manual",
      links: [],
      targets: [],
      messages: [],
      createdAt: ts,
      updatedAt: ts,
      ...agentSessionFromTurn("sess-1", agent, false, modelPool)
    };
  }

  it("resumes only when both tool and model pool match", () => {
    const task = taskWith("claude", "claude-zai");
    expect(canResumeAgentSession(task, { agent: "claude", modelPool: "claude-zai", conversation: false })).toBe(true);
    expect(canResumeAgentSession(task, { agent: "claude", modelPool: "claude-default", conversation: false })).toBe(false);
    expect(canResumeAgentSession(task, { agent: "codex", modelPool: "claude-zai", conversation: false })).toBe(false);
  });
});

describe("Pi runner adapter", () => {
  const bundle = builtinAgentConfigBundle();
  const tool = bundle.tools.find(t => t.id === "pi")!;
  const pool = bundle.pools.find(p => p.id === "pi-default")!;

  const caps = { piTools: true, piNoExtensions: true, piNoMcp: true, piNoApprove: true };
  it("blocks unverified read-only launches", () => {
    expect(() => buildLaunchArgs(tool, pool, { ...request, mode: "plan" })).toThrow(/upgrade Pi/i);
  });

  it("keeps Pi sessions outside project settings and supports nested provider model IDs", () => {
    const model = { ...pool, modelArgs: ["--model", "cloudflare-workers-ai/@cf/team/model"] };
    const plan = buildLaunchArgs(tool, model, { ...request, mode: "plan" }, caps);
    expect(plan.env["PI_CODING_AGENT_SESSION_DIR"]).toMatch(/sessions\/mission-control/);
    expect(plan.args.slice(-4)).toEqual(["--provider", "cloudflare-workers-ai", "--model", "@cf/team/model"]);
    const terminal = buildInteractiveLaunch({ ...tool, command: process.execPath }, model, process.cwd(), request);
    expect(terminal?.env["PI_CODING_AGENT_SESSION_DIR"]).toBe(plan.env["PI_CODING_AGENT_SESSION_DIR"]);
  });

  it("uses the chosen model, effort and exact session in both modes", () => {
    const sessionId = "f9618720-eedd-44ff-bbbe-0db5981aa998";
    const model = { ...pool, modelArgs: ["--model", "local/qwen"] };
    const options = { ...request, effort: "high" as const, sessionId };
    const args = ["--provider", "local", "--model", "qwen", "--thinking", "high", "--session-id", sessionId];
    expect(buildLaunchArgs(tool, model, options).args).toEqual(["--print", "--mode", "json", "--no-approve", ...args]);
    const terminal = { ...tool, command: process.execPath };
    expect(buildInteractiveLaunch(terminal, model, process.cwd(), options)?.args).toEqual([...args, "--", "do it"]);
    expect(() => buildInteractiveLaunch(terminal, model, process.cwd(), { mode: "plan" })).toThrow(/read-only/);
    expect(() => buildLaunchArgs(tool, pool, { ...request, sessionId: "../other" })).toThrow(/session/i);
  });

  it.each(["plan", "classify"] as const)("restricts Pi %s runs", mode => {
    expect(tool).toBeDefined();
    const spec = buildLaunchArgs(tool, pool, { ...request, mode }, caps);
    expect(spec.args).toEqual(expect.arrayContaining(["--print", "--no-extensions", "--no-mcp", "--no-approve", "--tools", "read,grep,find,ls"]));
    expect(spec.promptOnStdin).toBe(true);
    expect(() => buildLaunchArgs(tool, { ...pool, modelArgs: ["--tools", "bash"] }, { ...request, mode }, caps)).toThrow(/model/i);
  });
});
