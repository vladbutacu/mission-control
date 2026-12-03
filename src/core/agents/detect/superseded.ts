import { extractConfiguredModel } from "../config/model-identity.ts";
import type { ModelPoolConfig } from "../config/types.ts";
import type { DetectedTool } from "./types.ts";

/**
 * Saved pools that cannot run on an overridden provider: an explicit Anthropic model
 * id sent to the z.ai endpoint would fail. This is a view; saved config is never changed.
 * Pools that set their own `*_BASE_URL`, or pass no `--model`, still work and are kept.
 */
export function supersededPoolIds(
  detected: Pick<DetectedTool, "toolId" | "status" | "provider">,
  pools: ModelPoolConfig[]
): string[] {
  if (detected.status !== "ok" || !detected.provider.isOverride) return [];
  return pools
    .filter((pool) => {
      if (pool.toolId !== detected.toolId) return false;
      if (Object.keys(pool.modelEnv).some((key) => /BASE_URL/i.test(key))) return false;
      // Pools that pick their own Codex provider or profile do not depend on the default.
      if (pool.modelArgs.some((arg) => /model_provider|^--profile$/.test(arg))) return false;
      if (extractConfiguredModel(pool.modelArgs) === "(default)") return false;
      const provider = pool.identity?.provider;
      return !!provider && provider !== "unknown" && provider !== detected.provider.id;
    })
    .map((pool) => pool.id);
}
