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
  const [intelligence, setIntelligence] = useState(pool.intelligence ?? "");
  const detected = pool.profile?.detected;
  const initial = {
    description: pool.profile?.description ?? "", strengths: pool.profile?.strengths?.join(", ") ?? "",
    quotaGroup: pool.quotaGroup ?? "", rateSource: pool.profile?.rateSource ?? "", effectiveDate: pool.profile?.effectiveDate ?? ""
  };
  const [profile, setProfile] = useState(initial);
  function field(key: keyof typeof initial, label: string, placeholder = "") {
    return <EditField label={label} htmlFor={"profile-" + key}>
      <input class="input" id={"profile-" + key} {...(key === "effectiveDate" ? { type: "date" as const } : { type: "text" as const, placeholder, maxLength: 400 })} value={profile[key]}
        onInput={e => setProfile({ ...profile, [key]: e.currentTarget.value })} />
      {profile[key] && <button type="button" class="btn btn-sm" onClick={() => setProfile({ ...profile, [key]: "" })}>
        {placeholder ? "Use detected value" : "Clear"}</button>}
    </EditField>;
  }
  const initialRates = {
    input: String(pool.rates?.input ?? ""), output: String(pool.rates?.output ?? ""),
    cached: String(pool.rates?.cached ?? ""), write: String(pool.rates?.write ?? "")
  };
  const [rates, setRates] = useState(initialRates);
  const [effort, setEffort] = useState<ModelEffortSettings | undefined>(pool.effortSettings);
  const [error, setError] = useState<string | null>(null);
  const initialFields = modelEditFields(pool);
  const [fields, setFields] = useState<ModelEditFields>(initialFields);
  const initialCost = pool.cost ?? (pool.tier === "free" ? "free" : "unknown");
  const dirty = JSON.stringify(initial) !== JSON.stringify(profile) || intelligence !== (pool.intelligence ?? "") || JSON.stringify(rates) !== JSON.stringify(initialRates) ||
    reasoning !== (pool.reasoningClass ?? "") || cost !== initialCost ||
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
    const strengths = profile.strengths.toLowerCase().split(",").map(v => v.trim()).filter(Boolean);
    if (strengths.length > 12 || strengths.some(tag => !/^[a-z0-9-]{1,40}$/.test(tag))) {
      setError("Use up to 12 comma-separated strengths with letters, numbers and hyphens.");
      return;
    }
    const priced = cost === "metered" && Object.values(rates).some(Boolean);
    if (priced && (!rates.input || !rates.output)) {
      setError("Enter both input and output rates, or clear all rates.");
      return;
    }
    const prices = priced ? Object.fromEntries(Object.entries(rates).filter(([, value]) => value !== "")
      .map(([key, value]) => [key, Number(value)])) : undefined;
    setError(null);
    setSaving(true);
    try {
      await api("/api/agent-config/pools", {
        method: "PUT",
        body: JSON.stringify({ ...edited.pool, rates: prices, quotaGroup: profile.quotaGroup.trim() || undefined,
          profile: { ...pool.profile, version: 1, description: profile.description, strengths: strengths.length ? strengths : undefined,
            rateSource: priced ? profile.rateSource : undefined, effectiveDate: priced ? profile.effectiveDate : undefined }, intelligence: intelligence || undefined, reasoningClass: reasoning || undefined, cost, effortSettings: effort })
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
          <EditField label="Model id" htmlFor="settings-pool-model">
            <input id="settings-pool-model" class="input" value={fields.modelId}
              onInput={(e) => setFields({ ...fields, modelId: e.currentTarget.value })} />
          </EditField>
          <EditField label="Environment (JSON, optional)" htmlFor="settings-pool-env">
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
      <EditField label="Intelligence tier" htmlFor="metrics-class">
        <select class="select" id="metrics-class" value={intelligence}
          onChange={e => setIntelligence(e.currentTarget.value)}>
          <option value="">{detected?.intelligence ? "Automatic · " + detected.intelligence : "Unclassified"}</option>
          {["light", "standard", "advanced", "frontier"].map(value =>
            <option key={value} value={value}>{value[0]!.toUpperCase() + value.slice(1)}</option>)}
        </select>
      </EditField>
      {detected?.evidence && <small>{detected.evidence} · {detected.confidence} confidence</small>}
      {pool.features?.length ? <small>Capabilities · {pool.features.join(", ")}</small> : null}
      {field("description", "Model description", detected?.description)}
      {field("strengths", "Strengths", detected?.strengths?.join(", ") ?? "code, research, visual-qa")}
      {field("quotaGroup", "Shared quota group")}
      {cost === "metered" && field("rateSource", "USD rate source")}
      {cost === "metered" && field("effectiveDate", "Rates effective from")}
      {cost === "metered" && <fieldset class="settings-field">
        <legend>USD per million tokens · optional</legend>
        {(["input", "output", "cached", "write"] as const).map((key, i) =>
          <EditField key={key} label={["Input", "Output", "Cached input", "Cache writes"][i]!} htmlFor={"price-" + key}>
            <input class="input" type="number" min="0" step="any" id={"price-" + key} value={rates[key]}
              onInput={e => setRates({ ...rates, [key]: e.currentTarget.value })} />
          </EditField>)}
      </fieldset>}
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
