import path from "node:path";

import {
  displayPath,
  hostOf,
  readJsonIfExists,
  stripAnsi
} from "./safe.ts";
import type { DetectContext, DetectedModel, DetectedSource, ReaderResult } from "./types.ts";

export function opencodeFiles(ctx: Pick<DetectContext, "home">): string[] {
  return [path.join(ctx.home, ".config", "opencode", "opencode.json")];
}

/** `provider/model` lines from `opencode models`. */
export function parseOpencodeModels(stdout: string): string[] {
  return [...new Set(
    stripAnsi(stdout).split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l))
  )];
}

/** Provider names from `opencode auth list` (first column; no secrets are printed). */
export function parseOpencodeAuth(stdout: string): string[] {
  const names = stripAnsi(stdout)
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s{2,}/)[0] ?? "")
    .filter((n) => n && !/^(credentials|environment|\d+ )/i.test(n) && /^[\w]/.test(n));
  return [...new Set(names)];
}

function providerKind(id: string): string {
  if (/^(lmstudio|ollama|llama)/i.test(id)) return "local";
  if (/^zai|glm/i.test(id)) return "glm";
  return id;
}

export async function readOpencode(ctx: DetectContext): Promise<ReaderResult> {
  const sources: DetectedSource[] = [];
  const problems: string[] = [];

  const [modelsOut, authOut] = await Promise.all([
    ctx.run(ctx.command, ["models"]).catch((err: unknown) => {
      problems.push(err instanceof Error ? err.message : String(err));
      return "";
    }),
    ctx.run(ctx.command, ["auth", "list"]).catch(() => "")
  ]);

  const ids = parseOpencodeModels(modelsOut);
  if (ids.length > 0) sources.push({ kind: "cli-list", path: "opencode models" });
  const authNames = parseOpencodeAuth(authOut);
  if (authNames.length > 0) sources.push({ kind: "cli-list", path: "opencode auth list", keys: authNames });

  // Config adds hosts for local providers and is the fallback when the CLI list fails.
  const hosts = new Map<string, string>();
  const configModels: string[] = [];
  const [file] = opencodeFiles(ctx);
  try {
    const json = await readJsonIfExists(file!);
    const providers = (json?.["provider"] ?? json?.["providers"]) as Record<string, unknown> | undefined;
    if (providers && typeof providers === "object") {
      for (const [pid, def] of Object.entries(providers)) {
        const rec = def as { options?: { baseURL?: unknown }; models?: Record<string, unknown> } | null;
        const host = hostOf(rec?.options?.baseURL);
        if (host) hosts.set(pid, host);
        for (const m of Object.keys(rec?.models ?? {})) configModels.push(`${pid}/${m}`);
      }
      sources.push({ kind: "tool-config", path: displayPath(file!, ctx.home), keys: Object.keys(providers).sort() });
    }
  } catch {
    problems.push(`Couldn't read ${displayPath(file!, ctx.home)}`);
  }

  const fromList = ids.length > 0;
  const all = fromList ? ids : [...new Set(configModels)];
  const models: DetectedModel[] = all.map((full) => {
    const slash = full.indexOf("/");
    return {
      id: full,
      provider: full.slice(0, slash),
      verification: fromList ? "verified" : "unverified",
      verifiedBy: fromList ? "tool-list" : "config"
    };
  });

  const providerIds = [...new Set(models.map((m) => m.provider))];
  const only = providerIds.length === 1 ? providerIds[0]! : undefined;
  const provider = only
    ? { id: providerKind(only), label: only, ...(hosts.has(only) ? { host: hosts.get(only)! } : {}), isOverride: false }
    : { id: "multiple", label: `${providerIds.length} providers`, isOverride: false };

  if (models.length === 0 && problems.length > 0) {
    return { status: "read-error", provider, sources, models, error: problems[0]! };
  }
  return { status: "ok", provider, sources, models };
}
