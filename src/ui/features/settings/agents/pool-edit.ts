import type { ModelPoolConfig } from "../../../../core/agents/config/types.ts";

export interface ModelEditFields {
  displayName: string;
  modelId: string;
  /** JSON object of environment variables, or "" for none. */
  envRaw: string;
}

/** The fields the Advanced block of a model dialog starts from. */
export function modelEditFields(pool: ModelPoolConfig): ModelEditFields {
  const index = pool.modelArgs.indexOf("--model");
  const modelId = index >= 0 ? (pool.modelArgs[index + 1] ?? "") : "";
  const hasEnv = Object.keys(pool.modelEnv).length > 0;
  return { displayName: pool.displayName, modelId, envRaw: hasEnv ? JSON.stringify(pool.modelEnv, null, 2) : "" };
}

/**
 * Apply an edited name, model id and environment to a saved model. The pool id never changes
 * (it is the key workflows and overrides refer to). Returns a message instead of throwing so the
 * dialog can show it.
 */
export function applyModelEdit(
  pool: ModelPoolConfig,
  fields: ModelEditFields
): { ok: true; pool: ModelPoolConfig } | { ok: false; error: string } {
  const displayName = fields.displayName.trim();
  if (!displayName) return { ok: false, error: "A display name is required." };

  const modelId = fields.modelId.trim();
  const index = pool.modelArgs.indexOf("--model");
  if (index >= 0 && !modelId) return { ok: false, error: "A model id is required." };

  let modelEnv: Record<string, string> = {};
  if (fields.envRaw.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fields.envRaw);
    } catch {
      return { ok: false, error: 'Environment must be a JSON object, e.g. {"ANTHROPIC_BASE_URL":"https://..."}' };
    }
    const entries = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.entries(parsed) : null;
    if (!entries || entries.some(([, value]) => typeof value !== "string")) {
      return { ok: false, error: "Environment must be a JSON object whose values are all strings." };
    }
    modelEnv = Object.fromEntries(entries) as Record<string, string>;
  }

  const modelArgs = [...pool.modelArgs];
  if (index >= 0) modelArgs[index + 1] = modelId;
  else if (modelId) modelArgs.push("--model", modelId);
  return { ok: true, pool: { ...pool, displayName, modelArgs, modelEnv } };
}
