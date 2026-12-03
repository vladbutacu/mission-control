import { useState } from "preact/hooks";
import type { ModelPoolConfig, ModelEffortSettings } from "../../../../core/agents/config/types.ts";
import { EFFORT_LEVELS, isEffortLevel } from "../../../../core/types.ts";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { applyModelEdit, modelEditFields, type ModelEditFields } from "./pool-edit.js";

/** Cost & effort for one model, in a dialog opened from its row. */
export function CostEffortDialog({ pool, onClose }: { pool: ModelPoolConfig; onClose: () => void }) {
  const [saving, setSaving] = useState(false);
  const [reasoning, setReasoning] = useState(pool.reasoningClass ?? "");
  const [cost, setCost] = useState(pool.cost ?? (pool.tier === "free" ? "free" : "unknown"));
  const [effort, setEffort] = useState<ModelEffortSettings | undefined>(pool.effortSettings);
  const [error, setError] = useState<string | null>(null);
  const initialFields = modelEditFields(pool);
  const [fields, setFields] = useState<ModelEditFields>(initialFields);
  const initialCost = pool.cost ?? (pool.tier === "free" ? "free" : "unknown");
  const dirty = reasoning !== (pool.reasoningClass ?? "") || cost !== initialCost ||
    JSON.stringify(effort) !== JSON.stringify(pool.effortSettings) ||
    JSON.stringify(fields) !== JSON.stringify(initialFields);

  async function save(): Promise<void> {
    if (effort?.kind === "configurable" && effort.levels?.length === 0) {
      setError("Pick at least one supported effort level.");
      return;
    }
    const edited = applyModelEdit(pool, fields);
    if (!edited.ok) {
      setError(edited.error);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await api("/api/agent-config/pools", {
        method: "PUT",
        body: JSON.stringify({ ...edited.pool, reasoningClass: reasoning || undefined, cost, effortSettings: effort })
      });
      document.dispatchEvent(new Event("harness:refresh"));
      toast("Model routing settings saved.", { tone: "success" });
      onClose();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save routing preferences.", { tone: "error" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <EditDialog
      open
      title={`${pool.displayName}: cost & effort`}
      description="How routing treats this model."
      busy={saving}
      error={error}
      dirty={dirty}
      onClose={onClose}
      onSubmit={save}
      advanced={
        <>
          <EditField label="Display name" htmlFor="settings-pool-name">
            <input id="settings-pool-name" class="input" value={fields.displayName}
              onInput={(e) => setFields({ ...fields, displayName: e.currentTarget.value })} />
          </EditField>
          <EditField label="Model id" htmlFor="settings-pool-model" hint="Passed to --model.">
            <input id="settings-pool-model" class="input" value={fields.modelId}
              onInput={(e) => setFields({ ...fields, modelId: e.currentTarget.value })} />
          </EditField>
          <EditField label="Environment (JSON, optional)" htmlFor="settings-pool-env"
            hint="Variables set when this model launches, for a custom provider.">
            <textarea id="settings-pool-env" class="input" rows={4} value={fields.envRaw}
              onInput={(e) => setFields({ ...fields, envRaw: e.currentTarget.value })} />
          </EditField>
        </>
      }
    >
      <EditField label="Reasoning class" htmlFor="settings-reasoning">
        <select id="settings-reasoning" class="select" value={reasoning} onChange={(e) => setReasoning(e.currentTarget.value as typeof reasoning)}>
          <option value="">Unknown</option>
          <option value="standard">Standard</option>
          <option value="advanced">Advanced</option>
        </select>
      </EditField>
      <EditField label="Usage cost" htmlFor="settings-cost">
        <select id="settings-cost" class="select" value={cost} onChange={(e) => setCost(e.currentTarget.value as typeof cost)}>
          <option value="unknown">Unknown</option>
          <option value="free">Free</option>
          <option value="included">Included in subscription</option>
          <option value="metered">Metered</option>
        </select>
      </EditField>
      <EditField label="Model effort" htmlFor="settings-effort">
        <select id="settings-effort" class="select" value={effort?.kind === "fixed" ? effort.value : effort?.kind ?? ""}
          onChange={(e) => {
            const value = e.currentTarget.value;
            setEffort(isEffortLevel(value) ? { kind: "fixed", value } : value === "unknown" ? { kind: "unknown" }
              : value === "configurable" ? { kind: "configurable", levels: [...EFFORT_LEVELS] } : undefined);
          }}>
          <option value="">Tool default</option>
          <option value="unknown">Unknown</option>
          <option value="configurable">Configurable</option>
          {EFFORT_LEVELS.map((level) => <option key={level} value={level}>Fixed at {level}</option>)}
        </select>
      </EditField>
      {effort?.kind === "configurable" ? (
        <fieldset class="settings-field settings-levels">
          <legend>Supported effort levels</legend>
          {EFFORT_LEVELS.map((level) => {
            const levels = effort.levels ?? EFFORT_LEVELS;
            return (
              <label key={level} class="settings-check">
                <input type="checkbox" checked={levels.includes(level)} onChange={(e) =>
                  setEffort({ kind: "configurable", levels: e.currentTarget.checked ? [...levels, level] : levels.filter((item) => item !== level) })} />
                <span>{level}</span>
              </label>
            );
          })}
        </fieldset>
      ) : null}
    </EditDialog>
  );
}
