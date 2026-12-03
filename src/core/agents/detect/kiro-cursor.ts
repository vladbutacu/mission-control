import { inferProviderFromModel } from "../config/model-identity.ts";
import { fetchCursorModels } from "../config/models-discover-cursor.ts";
import { stripAnsi, withTimeout } from "./safe.ts";
import type { DetectContext, DetectedModel, ReaderResult } from "./types.ts";

/** Parse `kiro-cli chat --list-models`: `* auto  1.00x credits  description`. */
export function parseKiroModels(stdout: string): Array<{ id: string; isDefault: boolean }> {
  const out: Array<{ id: string; isDefault: boolean }> = [];
  for (const line of stripAnsi(stdout).split(/\r?\n/)) {
    const m = /^\s*(\*)?\s*([A-Za-z0-9][\w.-]*)\s+[\d.]+x\s+credits\b/.exec(line);
    if (m && !out.some((e) => e.id === m[2])) out.push({ id: m[2]!, isDefault: m[1] === "*" });
  }
  return out;
}

export async function readKiro(ctx: DetectContext): Promise<ReaderResult> {
  const provider = { id: "anthropic", label: "Anthropic (via Kiro)", isOverride: false };
  const parsed = parseKiroModels(await ctx.run(ctx.command, ["chat", "--list-models"]));
  const models: DetectedModel[] = parsed.map((m) => ({
    id: m.id,
    provider: inferProviderFromModel(m.id) ?? "unknown",
    ...(m.isDefault ? { role: "default" as const } : {}),
    verification: "verified",
    verifiedBy: "tool-list"
  }));
  if (models.length === 0) throw new Error("kiro-cli returned no models");
  return { status: "ok", provider, sources: [{ kind: "cli-list", path: "kiro-cli chat --list-models" }], models };
}

export async function readCursor(ctx: DetectContext): Promise<ReaderResult> {
  const provider = { id: "cursor", label: "Cursor", isOverride: false };
  try {
    const list = await withTimeout(fetchCursorModels(ctx.command, ctx.home));
    return {
      status: "ok",
      provider,
      sources: [{ kind: "cli-list", path: "cursor-agent --list-models" }],
      models: list.map((m) => ({
        id: m.id,
        displayName: m.displayName,
        provider: inferProviderFromModel(m.id) ?? "cursor",
        verification: "verified" as const,
        verifiedBy: "tool-list" as const
      }))
    };
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    if (/log ?in|sign ?in|auth|not authenticated/i.test(text)) {
      return { status: "needs-login", provider, sources: [], models: [], error: "Sign in to list models" };
    }
    throw err;
  }
}
