import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { describe, expect, it } from "vitest";
import { normalizeModelPool } from "../src/core/agents/config/normalize.ts";
import { applyModelEdit, modelEditFields } from "../src/ui/features/settings/agents/pool-edit.ts";
import { CostEffortDialog } from "../src/ui/features/settings/agents/routing-preferences.tsx";

function pool(extra: Record<string, unknown> = {}) {
  return normalizeModelPool({
    id: "claude-glm-5.2", toolId: "claude", displayName: "GLM 5.2", modelArgs: ["--model", "glm-5.2"],
    modelEnv: { ANTHROPIC_BASE_URL: "https://api.z.ai" }, enabled: true, ...extra
  });
}

describe("editing a saved model's name, id and environment", () => {
  it("starts from the saved values", () => {
    expect(modelEditFields(pool())).toEqual({
      displayName: "GLM 5.2",
      modelId: "glm-5.2",
      envRaw: JSON.stringify({ ANTHROPIC_BASE_URL: "https://api.z.ai" }, null, 2)
    });
    expect(modelEditFields(pool({ modelArgs: [], modelEnv: {} }))).toMatchObject({ modelId: "", envRaw: "" });
  });

  it("changes the name, the --model value and the env, and keeps the pool id", () => {
    const result = applyModelEdit(pool(), {
      displayName: "  GLM 5.3 ", modelId: " glm-5.3 ", envRaw: '{"ANTHROPIC_BASE_URL":"https://other.example"}'
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pool.id).toBe("claude-glm-5.2");
    expect(result.pool.displayName).toBe("GLM 5.3");
    expect(result.pool.modelArgs).toEqual(["--model", "glm-5.3"]);
    expect(result.pool.modelEnv).toEqual({ ANTHROPIC_BASE_URL: "https://other.example" });
  });

  it("clears the env and adds --model to a default pool only when an id is given", () => {
    const cleared = applyModelEdit(pool(), { displayName: "GLM", modelId: "glm-5.2", envRaw: "" });
    expect(cleared.ok && cleared.pool.modelEnv).toEqual({});
    const base = pool({ modelArgs: [], modelEnv: {} });
    const unchanged = applyModelEdit(base, { displayName: "Default", modelId: "", envRaw: "" });
    expect(unchanged.ok && unchanged.pool.modelArgs).toEqual([]);
    const added = applyModelEdit(base, { displayName: "Default", modelId: "x-1", envRaw: "" });
    expect(added.ok && added.pool.modelArgs).toEqual(["--model", "x-1"]);
  });

  it("refuses an empty name, an empty model id, and an env that is not a string map", () => {
    const fields = { displayName: "GLM", modelId: "glm-5.2", envRaw: "" };
    expect(applyModelEdit(pool(), { ...fields, displayName: " " })).toMatchObject({ ok: false });
    expect(applyModelEdit(pool(), { ...fields, modelId: "" })).toMatchObject({ ok: false });
    expect(applyModelEdit(pool(), { ...fields, envRaw: "{oops" })).toMatchObject({ ok: false });
    expect(applyModelEdit(pool(), { ...fields, envRaw: "[1]" })).toMatchObject({ ok: false });
    expect(applyModelEdit(pool(), { ...fields, envRaw: '{"A":1}' })).toMatchObject({ ok: false });
  });

  it("shows name, model id and environment under Advanced in the model's dialog", () => {
    const html = renderToString(h(CostEffortDialog, { pool: pool(), onClose() {} }));
    expect(html).toContain("<summary>Advanced</summary>");
    expect(html).toContain('id="settings-pool-name"');
    expect(html).toContain('id="settings-pool-model"');
    expect(html).toContain('id="settings-pool-env"');
    expect(html).toContain("glm-5.2");
  });
});
