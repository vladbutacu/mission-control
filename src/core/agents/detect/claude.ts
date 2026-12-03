import path from "node:path";

import { inferProviderFromModel } from "../config/model-identity.ts";
import { displayPath, hostOf, providerForHost, readJsonIfExists, SECRET_NAME } from "./safe.ts";
import type { DetectContext, DetectedModel, DetectedSource, ReaderResult } from "./types.ts";

const ROLE_KEYS = {
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL"
} as const;
const OTHER_KEYS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"];
/** Only these names are ever read from `env`; anything else is ignored. */
const WANTED = new Set<string>([...Object.values(ROLE_KEYS), ...OTHER_KEYS]);

/** Fixed files, lowest precedence first: user, then the open project (project overrides user). */
export function claudeFiles(ctx: Pick<DetectContext, "home" | "projectDir">): string[] {
  const files = [
    path.join(ctx.home, ".claude", "settings.json"),
    path.join(ctx.home, ".claude", "settings.local.json")
  ];
  if (ctx.projectDir) {
    files.push(
      path.join(ctx.projectDir, ".claude", "settings.json"),
      path.join(ctx.projectDir, ".claude", "settings.local.json")
    );
  }
  return files;
}

/** Claude Code has no list command: merge settings files and process env (env wins). */
export async function readClaude(ctx: DetectContext): Promise<ReaderResult> {
  const values = new Map<string, string>();
  const byLayer = new Map<string, Set<string>>();
  const secretNames = new Set<string>();
  let settingsModel: string | undefined;
  const sources: DetectedSource[] = [];

  const take = (layer: string, name: string, value: unknown): void => {
    if (typeof value !== "string" || !value.trim()) return;
    values.set(name, value.trim());
    for (const set of byLayer.values()) set.delete(name);
    const keys = byLayer.get(layer) ?? new Set<string>();
    keys.add(name);
    byLayer.set(layer, keys);
  };

  const unreadable: string[] = [];
  for (const file of claudeFiles(ctx)) {
    let json: Record<string, unknown> | undefined;
    try {
      json = await readJsonIfExists(file);
    } catch {
      unreadable.push(displayPath(file, ctx.home));
      continue;
    }
    if (!json) continue;
    const layer = displayPath(file, ctx.home);
    const env = json["env"];
    if (env && typeof env === "object") {
      for (const [name, value] of Object.entries(env as Record<string, unknown>)) {
        if (WANTED.has(name)) take(layer, name, value);
        else if (/^ANTHROPIC_/.test(name) && SECRET_NAME.test(name)) secretNames.add(name);
      }
    }
    if (typeof json["model"] === "string" && json["model"].trim()) {
      settingsModel = json["model"].trim();
      take(layer, "model", json["model"]);
    }
  }
  for (const [name, value] of Object.entries(ctx.env)) {
    if (WANTED.has(name)) take("process-env", name, value);
    else if (/^ANTHROPIC_/.test(name) && SECRET_NAME.test(name) && value) secretNames.add(name);
  }
  if (values.has("model")) settingsModel = values.get("model");

  for (const [layer, keys] of byLayer) {
    sources.push(
      layer === "process-env"
        ? { kind: "process-env", keys: [...keys].sort() }
        : { kind: "settings-file", path: layer, keys: [...keys].sort() }
    );
  }
  if (secretNames.size > 0) sources.push({ kind: "process-env", keys: [...secretNames].sort() });

  const host = hostOf(values.get("ANTHROPIC_BASE_URL"));
  const provider = providerForHost(host, "anthropic", "Anthropic");

  const models: DetectedModel[] = [];
  const add = (id: string, role: DetectedModel["role"]): void => {
    if (models.some((m) => m.id === id)) return;
    const family = inferProviderFromModel(id);
    // Matching family (or an unknown id behind a proxy) counts as verified by config.
    const ok = provider.isOverride ? family === provider.id || family === null : family === "anthropic" || family === null;
    models.push({
      id,
      provider: provider.id,
      ...(role ? { role } : {}),
      verification: ok ? "verified" : "unverified",
      verifiedBy: "config"
    });
  };
  for (const [role, key] of Object.entries(ROLE_KEYS)) {
    const id = values.get(key);
    if (id) add(id, role as DetectedModel["role"]);
  }
  const alias = values.get("ANTHROPIC_MODEL") ?? settingsModel;
  if (alias) {
    const mapped = alias in ROLE_KEYS ? values.get(ROLE_KEYS[alias as keyof typeof ROLE_KEYS]) : undefined;
    add(mapped ?? alias, "default");
  }
  const small = values.get("ANTHROPIC_SMALL_FAST_MODEL");
  if (small) add(small, "small");

  return {
    status: unreadable.length > 0 && models.length === 0 ? "read-error" : "ok",
    provider,
    sources,
    models,
    ...(unreadable.length > 0 ? { error: `Couldn't read ${unreadable.join(", ")}` } : {})
  };
}
