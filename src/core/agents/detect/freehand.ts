import { stripAnsi, withTimeout } from "./safe.ts";
import type { DetectContext, DetectedModel, ReaderResult } from "./types.ts";

const PROVIDERS = [
  ["openai-responses", "OpenAI / ChatGPT"],
  ["openai-chat", "OpenAI-compatible"],
  ["anthropic", "Anthropic"],
  ["copilot", "GitHub Copilot"]
] as const;

export const FREEHAND_SCAN_TIMEOUT_MS = 11_000;

function parseModels(stdout: string, provider: string): DetectedModel[] {
  const models = new Map<string, DetectedModel>();
  for (const line of stripAnsi(stdout).split(/\r?\n/)) {
    const match = /^([\w.][\w.:/@+-]*)(?:\s{2,}\((.+)\))?$/.exec(line.trim());
    if (!match) continue;
    const [, id, displayName] = match;
    models.set(id!, {
      id: id!, ...(displayName ? { displayName } : {}), provider,
      verification: "verified", verifiedBy: "tool-list"
    });
  }
  return [...models.values()];
}

export async function readFreehand(ctx: DetectContext): Promise<ReaderResult> {
  const results = await Promise.all(PROVIDERS.map(async ([id, label]) => {
    // Let FreeHand finish a rotating ChatGPT token refresh even after this scan stops waiting.
    const stdout = await withTimeout(
      ctx.run(ctx.command, ["models", "--provider", id], id === "openai-responses" ? 75_000 : 10_000),
      10_000
    ).catch(() => "");
    return { id, label, models: parseModels(stdout, id) };
  }));
  const available = results.filter(({ models }) => models.length > 0);
  if (!available.length) throw new Error("FreeHand could not list models from any provider.");
  const [first] = available;
  const provider = available.length === 1
    ? { id: first!.id, label: first!.label, isOverride: false }
    : { id: "multiple", label: `${available.length} providers`, isOverride: false };
  return {
    status: "ok", provider,
    sources: available.map(({ id }) => ({ kind: "cli-list", path: `freehand models --provider ${id}` })),
    models: available.flatMap(({ models }) => models)
  };
}
