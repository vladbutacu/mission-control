import { useState } from "preact/hooks";
import type { ModelPoolConfig, ModelEffortSettings } from "../../../../core/agents/config/types.ts";
import { EFFORT_LEVELS, isEffortLevel } from "../../../../core/types.ts";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog } from "../chrome.js";

/** Cost & effort for one model, in a dialog opened from its row. */
export function CostEffortDialog({ pool, onClose }: { pool: ModelPoolConfig; onClose: () => void }) {
  const [saving, setSaving] = useState(false);
  const [reasoning, setReasoning] = useState(pool.reasoningClass ?? "");
  const [cost, setCost] = useState(pool.cost ?? (pool.tier === "free" ? "free" : "unknown"));
  const [effort, setEffort] = useState<ModelEffortSettings | undefined>(pool.effortSettings);
  const noLevels = effort?.kind === "configurable" && effort.levels?.length === 0;

  async function save(): Promise<void> {
    setSaving(true);
    try {
      await api("/api/agent-config/pools", {
        method: "PUT",
        body: JSON.stringify({ ...pool, reasoningClass: reasoning || undefined, cost, effortSettings: effort })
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
      title={`${pool.displayName}: cost & effort`}
      description="How routing treats this model."
      saving={saving}
      saveDisabled={noLevels}
      onClose={onClose}
      onSave={save}
    >
      <label class="settings-field">
        <span>Reasoning class</span>
        <select class="select" value={reasoning} onChange={(e) => setReasoning(e.currentTarget.value as typeof reasoning)}>
          <option value="">Unknown</option>
          <option value="standard">Standard</option>
          <option value="advanced">Advanced</option>
        </select>
      </label>
      <label class="settings-field">
        <span>Usage cost</span>
        <select class="select" value={cost} onChange={(e) => setCost(e.currentTarget.value as typeof cost)}>
          <option value="unknown">Unknown</option>
          <option value="free">Free</option>
          <option value="included">Included in subscription</option>
          <option value="metered">Metered</option>
        </select>
      </label>
      <label class="settings-field">
        <span>Model effort</span>
        <select class="select" value={effort?.kind === "fixed" ? effort.value : effort?.kind ?? ""}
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
      </label>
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
