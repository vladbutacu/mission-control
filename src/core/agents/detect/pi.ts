import { parse } from "node:path";
import { stripAnsi } from "./safe.ts";
import type { DetectContext, DetectedModel, ReaderResult } from "./types.ts";

export async function readPi(ctx: DetectContext): Promise<ReaderResult> {
  const output = await ctx.run(ctx.command, ["--offline", "--no-extensions", "--no-mcp", "--no-approve", "--list-models"], undefined, parse(process.cwd()).root);
  const models: DetectedModel[] = [];
  for (const line of stripAnsi(output).split(/\r?\n/)) {
    const [provider, model, , , thinking, images] = line.trim().split(/\s+/);
    if (!provider || !model || !/^(yes|no)$/.test(thinking ?? "") || !/^(yes|no)$/.test(images ?? "")) continue;
    models.push({ id: provider + "/" + model, provider, verification: "verified", verifiedBy: "tool-list" });
  }
  const providers = new Set(models.map(model => model.provider));
  const only = providers.size === 1 ? models[0]?.provider : undefined;
  return {
    status: models.length ? "ok" : "needs-login",
    provider: { id: only ?? "multiple", label: only ?? providers.size + " providers", isOverride: false },
    sources: [{ kind: "cli-list", path: "pi --list-models" }],
    models
  };
}
