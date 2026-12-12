import type { ToolId } from "../../types.ts";
import { extractConfiguredModel } from "./model-identity.ts";
import type { AgentConfigBundle, ModelPoolConfig } from "./types.ts";

/** Provider-free, lower-case model name, so "openai/gpt-6-luna" and "gpt-6-luna" match. */
export function modelNameOf(pool: ModelPoolConfig): string {
  const model = extractConfiguredModel(pool.modelArgs).toLowerCase();
  return model.slice(model.lastIndexOf("/") + 1);
}

/** The pool itself when it runs on the tool, else the tool's enabled pool for the same model. */
export function equivalentPoolForTool(
  bundle: AgentConfigBundle,
  pool: ModelPoolConfig,
  toolId: ToolId
): ModelPoolConfig | undefined {
  if (pool.toolId === toolId) return pool;
  const name = modelNameOf(pool);
  if (name === "(default)") return undefined;
  return bundle.pools.find((other) => other.toolId === toolId && other.enabled && modelNameOf(other) === name);
}
