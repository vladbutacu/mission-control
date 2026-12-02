import { useState } from "preact/hooks";
import type { ModelPoolConfig, RoutingPolicyConfig, ModelEffortSettings } from "../../../../core/agents/config/types.ts";
import { EFFORT_LEVELS, isEffortLevel } from "../../../../core/types.ts";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";

function report(error: unknown): void {
  toast(error instanceof Error ? error.message : "Could not save routing preferences.", { tone: "error" });
}

export function SpendingPreferences({ policy }: { policy: RoutingPolicyConfig | undefined }) {
  const saved = policy ?? { costPreference: "balanced", allowMetered: false };
  const [busy, setBusy] = useState(false);
  async function save(next: RoutingPolicyConfig): Promise<void> {
    setBusy(true);
    try {
      await api("/api/agent-config/routing-policy", { method: "PUT", body: JSON.stringify(next) });
      document.dispatchEvent(new Event("harness:refresh"));
      toast("Spending preference saved.", { tone: "success" });
    } catch (error) { report(error); } finally { setBusy(false); }
  }
  return <div class="settings-row">
    <label class="settings-row-label" for="routing-spending">Routing spending preference</label>
    <div class="settings-row-control">
      <select id="routing-spending" class="select settings-control" disabled={busy} value={saved.costPreference}
        onChange={event => {
          const costPreference = event.currentTarget.value as RoutingPolicyConfig["costPreference"];
          void save({ costPreference, allowMetered: costPreference !== "no-extra-spend" && saved.allowMetered });
        }}>
        <option value="balanced">Use tool preferences</option>
        <option value="included-first">Prefer free and included usage</option>
        <option value="no-extra-spend">Only use free or included models</option>
      </select>
      <label><input type="checkbox" disabled={busy || saved.costPreference === "no-extra-spend"} checked={saved.allowMetered}
        onChange={event => void save({ ...saved, allowMetered: event.currentTarget.checked })} /> Allow metered usage</label>
    </div>
  </div>;
}

export function ModelRoutingPreferences({ pool }: { pool: ModelPoolConfig }) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [reasoning, setReasoning] = useState(pool.reasoningClass ?? "");
  const [cost, setCost] = useState(pool.cost ?? (pool.tier === "free" ? "free" : "unknown"));
  const [effort, setEffort] = useState<ModelEffortSettings | undefined>(pool.effortSettings);
  function open(): void {
    setReasoning(pool.reasoningClass ?? "");
    setCost(pool.cost ?? (pool.tier === "free" ? "free" : "unknown"));
    setEffort(pool.effortSettings);
    setEditing(true);
  }
  async function save(): Promise<void> {
    setBusy(true);
    try {
      await api("/api/agent-config/pools", { method: "PUT", body: JSON.stringify({
        ...pool, reasoningClass: reasoning || undefined, cost, effortSettings: effort
      }) });
      document.dispatchEvent(new Event("harness:refresh"));
      setEditing(false);
      toast("Model routing settings saved.", { tone: "success" });
    } catch (error) { report(error); } finally { setBusy(false); }
  }
  if (!editing) return <button type="button" class="btn btn-ghost btn-sm" aria-label={`Edit routing for ${pool.displayName}`} onClick={open}>Edit routing</button>;
  return <fieldset disabled={busy} class="wf-field">
    <legend>{pool.displayName} routing</legend>
    <label>Reasoning class <select class="select" value={reasoning} onChange={e => setReasoning(e.currentTarget.value)}>
      <option value="">Unknown</option><option value="standard">Standard</option><option value="advanced">Advanced</option>
    </select></label>
    <label>Usage cost <select class="select" value={cost} onChange={e => setCost(e.currentTarget.value as typeof cost)}>
      <option value="unknown">Unknown</option><option value="free">Free</option>
      <option value="included">Included in subscription</option><option value="metered">Metered</option>
    </select></label>
    <label>Model effort <select class="select" value={effort?.kind === "fixed" ? effort.value : effort?.kind ?? ""}
      onChange={e => {
        const value = e.currentTarget.value;
        setEffort(isEffortLevel(value) ? { kind: "fixed", value } : value === "unknown" ? { kind: "unknown" }
          : value === "configurable" ? { kind: "configurable", levels: [...EFFORT_LEVELS] } : undefined);
      }}>
      <option value="">Tool default</option><option value="unknown">Unknown</option><option value="configurable">Configurable</option>
      {EFFORT_LEVELS.map(level => <option key={level} value={level}>Fixed at {level}</option>)}
    </select></label>
    {effort?.kind === "configurable" && <fieldset><legend>Supported effort levels</legend>{EFFORT_LEVELS.map(level => {
      const levels = effort.levels ?? EFFORT_LEVELS;
      return <label key={level}><input type="checkbox" checked={levels.includes(level)} onChange={e =>
        setEffort({ kind: "configurable", levels: e.currentTarget.checked ? [...levels, level] : levels.filter(item => item !== level) })} /> {level} </label>;
    })}</fieldset>}
    <div><button type="button" class="btn btn-sm" disabled={effort?.kind === "configurable" && effort.levels?.length === 0} onClick={() => void save()}>Save</button>
    <button type="button" class="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>Cancel</button></div>
  </fieldset>;
}
