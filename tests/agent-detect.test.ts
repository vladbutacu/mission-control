import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { normalizeBundle } from "../src/core/agents/config/normalize.ts";
import { createDetector, findBrokenSymlink, type DetectDeps } from "../src/core/agents/detect/index.ts";
import { parseCodexConfig } from "../src/core/agents/detect/codex.ts";
import { parseKiroModels } from "../src/core/agents/detect/kiro-cursor.ts";
import { parseOpencodeAuth, parseOpencodeModels } from "../src/core/agents/detect/opencode.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

const SECRET = "sk-test-SECRETVALUE-0123456789";
const bundle = normalizeBundle({
  tools: [
    { id: "claude", command: "claude", adapter: "claude" },
    { id: "pi", command: "pi", adapter: "pi" },
    { id: "opencode", command: "opencode", adapter: "opencode" },
    { id: "codex", command: "codex", adapter: "codex" },
    { id: "kiro", command: "kiro-cli", adapter: "acp" },
    { id: "cursor", command: "cursor-agent", adapter: "acp" },
    { id: "grok", command: "grok", adapter: "grok" },
    { id: "freehand", command: "freehand", adapter: "acp" }
  ],
  pools: [],
  profiles: []
});
const tool = (id: string) => bundle.tools.filter((t) => t.id === id);

describe("agent tool detection", () => {
  let home: string;
  let now: number;
  let runs: string[][];
  let outputs: Record<string, string | Error>;

  const deps = (over: Partial<DetectDeps> = {}): DetectDeps => ({
    home,
    env: {},
    now: () => now,
    run: async (command, args) => {
      runs.push([command, ...args]);
      const out = outputs[args.join(" ")];
      if (out instanceof Error) throw out;
      return out ?? "";
    },
    fetchCodexModels: async () => null,
    resolveCommand: (t) => `/fixture/bin/${t.command}`,
    findBrokenLink: async () => undefined,
    ...over
  });

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "harness-detect-"));
    now = Date.parse("2026-12-03T10:00:00Z");
    runs = [];
    outputs = {};
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function writeClaude(env: Record<string, string>, model = "opus"): Promise<string> {
    const file = path.join(home, ".claude", "settings.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ model, env }));
    return file;
  }

  it("reads Claude overrides, maps aliases, returns host only and no secret value", async () => {
    await writeClaude({
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic?x=1",
      ANTHROPIC_AUTH_TOKEN: SECRET,
      ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.4[1m]",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-5.4[1m]",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-5.3-flash"
    });
    const [result] = await createDetector(deps()).detect(tool("claude"), []);
    expect(result).toMatchObject({
      toolId: "claude",
      status: "ok",
      provider: { id: "glm", label: "Z.AI (GLM)", host: "api.z.ai", isOverride: true }
    });
    // Sonnet maps to the same id as Opus, so it appears once.
    expect(result!.models.map((m) => [m.id, m.role])).toEqual([
      ["glm-5.4[1m]", "opus"],
      ["glm-5.3-flash", "haiku"]
    ]);
    expect(result!.models.every((m) => m.verification === "verified" && m.verifiedBy === "config")).toBe(true);
    const text = JSON.stringify(result);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("x=1");
    expect(text).not.toContain(home);
    // Name only for the auth key.
    expect(result!.sources.some((s) => s.keys?.includes("ANTHROPIC_AUTH_TOKEN"))).toBe(true);
  });

  it("lets process env win over settings and never leaks env secret values", async () => {
    await writeClaude({ ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" });
    const [result] = await createDetector(
      deps({ env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_API_KEY: SECRET, ANTHROPIC_MODEL: "claude-opus-4-8" } })
    ).detect(tool("claude"), []);
    expect(result!.provider).toMatchObject({ id: "anthropic", isOverride: false });
    expect(result!.sources.find((s) => s.kind === "process-env")?.keys).toContain("ANTHROPIC_BASE_URL");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("reports a bad settings file as read-error without its content", async () => {
    const file = path.join(home, ".claude", "settings.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `{ "env": { "ANTHROPIC_AUTH_TOKEN": "${SECRET}" `);
    const [result] = await createDetector(deps()).detect(tool("claude"), []);
    expect(result!.status).toBe("read-error");
    expect(result!.error).toBe("Couldn't read ~/.claude/settings.json");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("discovers Pi provider-qualified models offline", async () => {
    outputs["--offline --no-extensions --no-mcp --no-approve --list-models"] =
      "provider  model  context  max-out  thinking  images\nlocal  qwen  32K  4K  yes  no\nproxy  team/model  64K  8K  no  yes";
    const [result] = await createDetector(deps()).detect(tool("pi"), []);
    expect(result?.models.map(model => model.id)).toEqual(["local/qwen", "proxy/team/model"]);
  });

  it("reads opencode models, auth names and local provider host", async () => {
    outputs["models"] = "lmstudio/qwen/qwen3.5-9b\nopenai/gpt-5.6-luna\nzai-coding-plan/glm-5.4\n";
    outputs["auth list"] = "LM Studio (local)  API key  stored\nOpenAI  OpenAI  stored\n";
    const file = path.join(home, ".config", "opencode", "opencode.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ provider: { lmstudio: { options: { baseURL: "http://192.168.0.3:1234/v1", apiKey: SECRET } } } }));
    const [result] = await createDetector(deps()).detect(tool("opencode"), []);
    expect(result!.provider).toMatchObject({ id: "multiple", label: "3 providers" });
    expect(result!.models.map((m) => m.provider)).toEqual(["lmstudio", "openai", "zai-coding-plan"]);
    expect(result!.sources.find((s) => s.path === "opencode auth list")?.keys).toEqual(["LM Studio (local)", "OpenAI"]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain("192.168.0.3:1234");
    expect(parseOpencodeModels("\u001b[0mfoo/bar\nnoise")).toEqual(["foo/bar"]);
    expect(parseOpencodeAuth("Z.AI  key  stored")).toEqual(["Z.AI"]);
  });

  it("reads Codex config, marks a custom provider, uses host only", async () => {
    const file = path.join(home, ".codex", "config.toml");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      `model = "qwen-local"\nmodel_provider = "lmstudio_lan"\n[model_providers.lmstudio_lan]\nbase_url = "http://192.168.0.3:1234/v1"\nenv_key = "${SECRET}"\n`
    );
    const [result] = await createDetector(
      deps({ fetchCodexModels: async () => ({ data: [{ model: "gpt-6.2-astra", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] }) })
    ).detect(tool("codex"), []);
    expect(result!.provider).toMatchObject({ host: "192.168.0.3", isOverride: true });
    expect(result!.models.map((m) => m.id)).toEqual(["qwen-local", "gpt-6.2-astra"]);
    expect(result!.models[1]!.effortLevels).toEqual(["high"]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(parseCodexConfig('model = "a"\n[x]\nmodel = "b"').model).toBe("a");
  });

  it("reads Kiro models and marks the default", async () => {
    outputs["chat --list-models"] =
      "Available models (* = default):\n\n* auto  1.00x credits  Models\n  claude-opus-5.5  2.00x credits  Opus\n";
    const [result] = await createDetector(deps()).detect(tool("kiro"), []);
    expect(result!.models.map((m) => [m.id, m.role])).toEqual([["auto", "default"], ["claude-opus-5.5", undefined]]);
    expect(parseKiroModels("nothing")).toEqual([]);
  });

  it("lists FreeHand models from multiple providers even when another provider fails", async () => {
    outputs["models --provider openai-responses"] = "gpt-5  (GPT-5)\ngpt-5  (GPT-5)\n";
    outputs["models --provider copilot"] = "gpt-5\n";
    outputs["models --provider anthropic"] = new Error("No Anthropic API key");
    const [result] = await createDetector(deps()).detect(tool("freehand"), []);
    expect(result).toMatchObject({
      status: "ok",
      provider: { label: "2 providers", isOverride: false },
      models: [
        { id: "gpt-5", displayName: "GPT-5", provider: "openai-responses", verification: "verified" },
        { id: "gpt-5", provider: "copilot", verification: "verified" }
      ]
    });
  });

  it("returns no-detector for Grok, not-installed, and broken-install", async () => {
    const [grok] = await createDetector(deps()).detect(tool("grok"), []);
    expect(grok!.status).toBe("no-detector");
    const missing = await createDetector(deps({ resolveCommand: () => null })).detect(bundle.tools, []);
    expect(missing.every((t) => t.status === "not-installed")).toBe(true);
    const [broken] = await createDetector(
      deps({ resolveCommand: () => null, findBrokenLink: async () => path.join(home, ".local", "bin", "grok") })
    ).detect(tool("grok"), []);
    expect(broken).toMatchObject({ status: "broken-install", error: expect.stringContaining("~/.local/bin/grok") });
  });

  it("finds a dangling symlink in PATH", async () => {
    const bin = path.join(home, "bin");
    await mkdir(bin);
    await symlink(path.join(home, "missing-target"), path.join(bin, "grok"));
    expect(await findBrokenSymlink(["grok"], home, bin)).toBe(path.join(bin, "grok"));
    expect(await findBrokenSymlink(["other"], home, bin)).toBeUndefined();
  });

  it("caches for 5 minutes, busts on config mtime, and refresh bypasses", async () => {
    outputs["models"] = "openai/gpt-5.6-luna";
    const detector = createDetector(deps());
    const configFile = path.join(home, ".config", "opencode", "opencode.json");
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, "{}");
    await detector.detect(tool("opencode"), []);
    const calls = () => runs.filter((r) => r[1] === "models").length;
    expect(calls()).toBe(1);
    now += 4 * 60_000;
    await detector.detect(tool("opencode"), []);
    expect(calls()).toBe(1);
    await utimes(configFile, new Date(), new Date(Date.now() + 10_000));
    await detector.detect(tool("opencode"), []);
    expect(calls()).toBe(2);
    await detector.detect(tool("opencode"), [], { refresh: true });
    expect(calls()).toBe(3);
    now += 6 * 60_000;
    await detector.detect(tool("opencode"), []);
    expect(calls()).toBe(4);
  });

  it("times out a slow list command and keeps the last good result", async () => {
    outputs["chat --list-models"] = "* auto  1.00x credits  x\n";
    const detector = createDetector(deps());
    await detector.detect(tool("kiro"), []);
    let release: () => void = () => undefined;
    const slow = createDetector(
      deps({ run: () => new Promise<string>((resolve) => { release = () => resolve(""); }) })
    );
    const started = Date.now();
    const [result] = await slow.detect(tool("kiro"), []);
    release();
    expect(Date.now() - started).toBeGreaterThanOrEqual(5_000);
    expect(result).toMatchObject({ status: "read-error", error: "Timed out after 5s" });
    now += 6 * 60_000;
    outputs["chat --list-models"] = new Error("boom");
    const [again] = await detector.detect(tool("kiro"), []);
    expect(again!.models.map((m) => m.id)).toEqual(["auto"]);
    expect(again!.error).toContain("boom");
  }, 20_000);

  it("applies Claude settings in order: user, user local, project, project local, process env", async () => {
    await writeClaude({ ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic", ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-user", ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-haiku-user" });
    const project = path.join(home, "repo");
    await mkdir(path.join(project, ".claude"), { recursive: true });
    await writeFile(path.join(project, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-project", ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-sonnet-project" } }));
    await writeFile(path.join(project, ".claude", "settings.local.json"), JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-project-local" } }));
    const detector = createDetector(deps());
    const [withProject] = await detector.detect(tool("claude"), [], { projectDir: project });
    const byRole = Object.fromEntries(withProject!.models.map((m) => [m.role, m.id]));
    // Project local beats project beats user; untouched user keys still apply.
    expect(byRole).toMatchObject({ opus: "glm-project-local", sonnet: "glm-sonnet-project", haiku: "glm-haiku-user" });
    expect(withProject!.sources.some((s) => s.path === "~/repo/.claude/settings.local.json")).toBe(true);
    // Without a project only user settings count, and the cache is keyed per project.
    const [userOnly] = await detector.detect(tool("claude"), []);
    expect(Object.fromEntries(userOnly!.models.map((m) => [m.role, m.id]))).toMatchObject({ opus: "glm-user" });
    // Process env still wins over every file.
    const [env] = await createDetector(deps({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-env" } })).detect(tool("claude"), [], { projectDir: project });
    expect(env!.models.find((m) => m.role === "opus")?.id).toBe("glm-env");
    // Project files are fixed names under the project dir; nothing else is read.
    expect(JSON.stringify(withProject)).not.toContain(project);
  });

  it("supersedes OpenAI pools only when Codex selects another provider", async () => {
    const codexBundle = normalizeBundle({
      tools: [{ id: "codex", command: "codex", adapter: "codex" }],
      pools: [
        { id: "gpt-a", toolId: "codex", modelArgs: ["--model", "gpt-6.2-astra"], capabilities: ["author"] },
        { id: "gpt-profile", toolId: "codex", modelArgs: ["-c", "model_provider=openai", "--model", "gpt-6"], capabilities: ["author"] }
      ],
      profiles: []
    });
    const toml = async (body: string): Promise<void> => {
      const file = path.join(home, ".codex", "config.toml");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, body);
    };
    const lan = '[model_providers.lmstudio_lan]\nbase_url = "http://192.168.0.3:1234/v1"\n';
    const detect = async () => (await createDetector(deps()).detect(codexBundle.tools, codexBundle.pools))[0]!;

    // Provider defined but not selected (the real machine): OpenAI stays usable.
    await toml(`model = "gpt-6.2-astra"\n${lan}`);
    expect(await detect()).toMatchObject({ provider: { id: "openai", isOverride: false }, supersededPoolIds: [] });

    // Selected custom provider replaces the built-in OpenAI pools, except a pool that picks its own provider.
    await toml(`model = "qwen-local"\nmodel_provider = "lmstudio_lan"\n${lan}`);
    expect(await detect()).toMatchObject({ provider: { id: "local", isOverride: true }, supersededPoolIds: ["gpt-a"] });

    // Codex built-in local providers need no table.
    await toml('model_provider = "lmstudio"\nmodel = "qwen"\n');
    expect(await detect()).toMatchObject({ provider: { id: "local", label: "lmstudio", isOverride: true }, supersededPoolIds: ["gpt-a"] });

    // Explicitly selecting openai is not an override.
    await toml('model_provider = "openai"\n');
    expect((await detect()).supersededPoolIds).toEqual([]);
  });

  it("lists superseded pools only when the provider is an override", async () => {
    await writeClaude({ ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic", ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.4" });
    const full = normalizeBundle({
      tools: [{ id: "claude", command: "claude", adapter: "claude" }],
      pools: [
        { id: "claude-opus", toolId: "claude", modelArgs: ["--model", "claude-opus-4-8"], capabilities: ["author"] },
        { id: "glm-own", toolId: "claude", modelArgs: ["--model", "glm-5.4"], capabilities: ["author"] },
        { id: "own-endpoint", toolId: "claude", modelArgs: ["--model", "claude-sonnet-5"], modelEnv: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" }, capabilities: ["author"] },
        { id: "harness-default", toolId: "claude", modelArgs: [], capabilities: ["author"] }
      ],
      profiles: []
    });
    const [result] = await createDetector(deps()).detect(full.tools, full.pools);
    expect(result!.supersededPoolIds).toContain("claude-opus");
    expect(result!.supersededPoolIds).not.toContain("glm-own");
    expect(result!.supersededPoolIds).not.toContain("own-endpoint");
    expect(result!.supersededPoolIds).not.toContain("harness-default");
    const [native] = await createDetector(deps({ home: path.join(home, "empty") })).detect(full.tools, full.pools);
    expect(native!.supersededPoolIds).toEqual([]);
  });
});

describe("GET /api/agent-config/detected", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-detect-api-"));
    await ensureHarnessRepository(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("returns a DetectedTool[] without touching the live machine or saved config", async () => {
    const app = createServer({ root, testMode: true });
    const before = await request(app).get("/api/agent-config");
    const res = await request(app).get("/api/agent-config/detected");
    expect(res.status).toBe(200);
    expect(res.body.map((t: { toolId: string }) => t.toolId).sort()).toEqual(
      ["claude", "codex", "cursor", "freehand", "grok", "kiro", "opencode", "pi"]
    );
    expect(res.body[0]).toEqual(expect.objectContaining({ status: "not-installed", supersededPoolIds: [], models: [] }));
    expect((await request(app).get("/api/agent-config/detected?tool=kiro&refresh=1")).body).toHaveLength(1);
    expect((await request(app).get("/api/agent-config/detected?tool=nope")).status).toBe(404);
    expect((await request(app).get("/api/agent-config/detected?project=nope")).status).toBe(404);
    const after = await request(app).get("/api/agent-config");
    expect(after.body.config).toEqual(before.body.config);
  });
});
