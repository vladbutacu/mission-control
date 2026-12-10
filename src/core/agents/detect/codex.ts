import path from "node:path";

import { mapCodexModels } from "../config/usage-providers.ts";
import { displayPath, hostOf, providerForHost, readTextIfExists, withTimeout } from "./safe.ts";
import type { DetectContext, DetectedModel, ReaderResult } from "./types.ts";

export function codexFiles(ctx: Pick<DetectContext, "home">): string[] {
  return [path.join(ctx.home, ".codex", "config.toml")];
}

export interface CodexConfig {
  model?: string | undefined;
  modelProvider?: string | undefined;
  effort?: string | undefined;
  /** provider id -> base_url host */
  providerHosts: Map<string, string | undefined>;
}

function unquote(raw: string): string | undefined {
  const m = /^\s*(?:"([^"]*)"|'([^']*)')/.exec(raw);
  return m ? (m[1] ?? m[2]) : undefined;
}

/**
 * Minimal TOML read: only top-level `model`, `model_provider`, `model_reasoning_effort`
 * and `[model_providers.<id>] base_url`. Everything else, including env_key, is skipped.
 * shortcut: not a full TOML parser (dotted keys, inline tables); upgrade if Codex needs more.
 */
export function parseCodexConfig(text: string): CodexConfig {
  const cfg: CodexConfig = { providerHosts: new Map() };
  let table = "";
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const header = /^\[\s*([^\]]+?)\s*\]$/.exec(t);
    if (header) {
      table = header[1]!;
      const p = /^model_providers\.(?:"([^"]+)"|([\w-]+))$/.exec(table);
      if (p) cfg.providerHosts.set((p[1] ?? p[2])!, undefined);
      continue;
    }
    const kv = /^([\w-]+)\s*=\s*(.*)$/.exec(t);
    if (!kv) continue;
    const [, key, rawValue] = kv;
    if (table === "") {
      const v = unquote(rawValue!);
      if (key === "model") cfg.model = v;
      else if (key === "model_provider") cfg.modelProvider = v;
      else if (key === "model_reasoning_effort") cfg.effort = v;
    } else if (key === "base_url") {
      const p = /^model_providers\.(?:"([^"]+)"|([\w-]+))$/.exec(table);
      if (p) cfg.providerHosts.set((p[1] ?? p[2])!, hostOf(unquote(rawValue!)));
    }
  }
  return cfg;
}

export async function readCodex(ctx: DetectContext): Promise<ReaderResult> {
  const [file] = codexFiles(ctx);
  const shown = displayPath(file!, ctx.home);
  let cfg: CodexConfig = { providerHosts: new Map() };
  let configError: string | undefined;
  let configRead = false;
  try {
    const text = await readTextIfExists(file!);
    if (text !== undefined) {
      cfg = parseCodexConfig(text);
      configRead = true;
    }
  } catch {
    configError = `Couldn't read ${shown}`;
  }

  // Only the provider SELECTED by `model_provider` is active. A provider that is merely
  // defined under [model_providers.*] is reachable by profile or `-c`, so OpenAI stays usable.
  const custom = cfg.modelProvider && cfg.modelProvider !== "openai" ? cfg.modelProvider : undefined;
  const host = custom ? cfg.providerHosts.get(custom) : undefined;
  const provider = custom
    ? host
      ? { ...providerForHost(host, "openai", custom), isOverride: true }
      : { id: /^(ollama|lmstudio)/i.test(custom) ? "local" : "unknown", label: custom, isOverride: true }
    : providerForHost(undefined, "openai", "OpenAI");

  const sources: ReaderResult["sources"] = [];
  if (configRead) {
    const keys = [cfg.model ? "model" : "", cfg.modelProvider ? "model_provider" : "", cfg.effort ? "model_reasoning_effort" : ""]
      .filter(Boolean);
    sources.push({ kind: "tool-config", path: shown, keys: [...keys, ...[...cfg.providerHosts.keys()].map((id) => `model_providers.${id}`)] });
  }

  const models: DetectedModel[] = [];
  let listError: string | undefined;
  try {
    for (const m of mapCodexModels(await withTimeout(ctx.fetchCodexModels(ctx.command)))) {
      models.push({
        id: m.id,
        displayName: m.displayName,
        ...(m.description ? { description: m.description } : {}),
        provider: "openai",
        ...(m.id === cfg.model ? { role: "default" as const } : {}),
        ...(m.effortLevels ? { effortLevels: m.effortLevels } : {}),
        verification: "verified",
        verifiedBy: "tool-list"
      });
    }
    if (models.length > 0) sources.push({ kind: "cli-list", path: "codex app-server model/list" });
  } catch (err) {
    listError = err instanceof Error ? err.message : String(err);
  }

  // The selected model may live on a custom provider and so be absent from the catalog.
  if (cfg.model) {
    const existing = models.find((m) => m.id === cfg.model);
    if (custom) {
      if (existing) models.splice(models.indexOf(existing), 1);
      models.unshift({ id: cfg.model, provider: provider.id, role: "default", verification: "verified", verifiedBy: "config" });
    } else if (!existing) {
      models.unshift({ id: cfg.model, provider: "openai", role: "default", verification: "verified", verifiedBy: "config" });
    }
  }

  const error = configError ?? (models.length === 0 ? listError : undefined);
  return { status: error && models.length === 0 ? "read-error" : "ok", provider, sources, models, ...(error ? { error } : {}) };
}
