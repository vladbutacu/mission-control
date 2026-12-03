import type { VNode } from "preact";
import { useState } from "preact/hooks";
import type { AiPreference } from "../../../../core/agents/config/preferences.ts";
import type { AgentConfigBundle, RoutingPolicyConfig } from "../../../../core/agents/config/types.ts";
import type { HarnessSettings } from "../../../../core/settings.ts";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { Chip, EditDialog, RowButton, SettingsBlock } from "../chrome.js";
import { AgentTerminal, aiOverrideRows, ChoiceEditor } from "./ai-preferences.js";
import { agentOptions, spendingLabel } from "./defaults-labels.js";
import { supersededPoolIds } from "./use-detected.js";

type Patch = (patch: Partial<HarnessSettings>, silent?: boolean) => Promise<void>;

function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

function minutes(ms: number): number {
  return Math.round(ms / 60_000);
}

function DefaultAgentRow({ settings, applyPatch }: { settings: HarnessSettings; applyPatch: Patch }): VNode {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(settings.defaultAgent);
  const options = agentOptions();
  const label = options.find((option) => option.value === settings.defaultAgent)?.label ?? settings.defaultAgent;
  return (
    <>
      <RowButton
        label="Default agent"
        description="Used by AI operations and workflow steps that follow the app default."
        value={label}
        onOpen={() => { setValue(settings.defaultAgent); setOpen(true); }}
      />
      {open ? (
        <EditDialog
          title="Default agent"
          description="Used by AI operations and workflow steps that follow the app default."
          onClose={() => setOpen(false)}
          onSave={async () => { await applyPatch({ defaultAgent: value }, false); setOpen(false); }}
        >
          <label class="settings-field">
            <span>Agent</span>
            <select class="select" value={value} onChange={(e) => setValue(e.currentTarget.value as HarnessSettings["defaultAgent"])}>
              {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
        </EditDialog>
      ) : null}
    </>
  );
}

function SpendingRow({ policy }: { policy: RoutingPolicyConfig | undefined }): VNode {
  const saved = policy ?? { costPreference: "balanced", allowMetered: false };
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<RoutingPolicyConfig>(saved);
  const [saving, setSaving] = useState(false);
  async function save(): Promise<void> {
    setSaving(true);
    try {
      await api("/api/agent-config/routing-policy", { method: "PUT", body: JSON.stringify(draft) });
      refresh();
      toast("Spending preference saved.", { tone: "success" });
      setOpen(false);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save the spending preference.", { tone: "error" });
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <RowButton
        label="Spending"
        description="Which models routing may pick."
        value={spendingLabel(saved)}
        onOpen={() => { setDraft(saved); setOpen(true); }}
      />
      {open ? (
        <EditDialog title="Spending" description="Which models routing may pick." saving={saving}
          onClose={() => setOpen(false)} onSave={save}>
          <label class="settings-field">
            <span>Routing spending preference</span>
            <select class="select" value={draft.costPreference} onChange={(e) => {
              const costPreference = e.currentTarget.value as RoutingPolicyConfig["costPreference"];
              setDraft({ costPreference, allowMetered: costPreference !== "no-extra-spend" && draft.allowMetered });
            }}>
              <option value="balanced">Use tool preferences</option>
              <option value="included-first">Prefer free and included usage</option>
              <option value="no-extra-spend">Only use free or included models</option>
            </select>
          </label>
          <label class="settings-check">
            <input type="checkbox" checked={draft.allowMetered} disabled={draft.costPreference === "no-extra-spend"}
              onChange={(e) => setDraft({ ...draft, allowMetered: e.currentTarget.checked })} />
            <span>Allow metered usage</span>
          </label>
        </EditDialog>
      ) : null}
    </>
  );
}

function RunWarningsRow({ settings, applyPatch }: { settings: HarnessSettings; applyPatch: Patch }): VNode {
  const { staleMs, longRunMs } = settings.activityThresholds;
  const [open, setOpen] = useState(false);
  const [stale, setStale] = useState(minutes(staleMs));
  const [longRun, setLongRun] = useState(minutes(longRunMs));
  const valid = Number.isFinite(stale) && stale >= 1 && Number.isFinite(longRun) && longRun >= 2;
  return (
    <>
      <RowButton
        label="Run warnings"
        description="Stale after · long-running after"
        value={`${minutes(staleMs)} min · ${minutes(longRunMs)} min`}
        onOpen={() => { setStale(minutes(staleMs)); setLongRun(minutes(longRunMs)); setOpen(true); }}
      />
      {open ? (
        <EditDialog
          title="Run warnings"
          description="When a running task is flagged in the UI."
          saveDisabled={!valid}
          onClose={() => setOpen(false)}
          onSave={async () => {
            await applyPatch({ activityThresholds: { staleMs: Math.floor(stale) * 60_000, longRunMs: Math.floor(longRun) * 60_000 } }, false);
            setOpen(false);
          }}
        >
          <label class="settings-field">
            <span>No-activity warning (minutes)</span>
            <input class="input" type="number" min={1} step={1} value={stale}
              onInput={(e) => setStale(Number(e.currentTarget.value))} />
            <small>Minutes without agent output before the UI marks a running task as stale.</small>
          </label>
          <label class="settings-field">
            <span>Long-running warning (minutes)</span>
            <input class="input" type="number" min={2} step={1} value={longRun}
              onInput={(e) => setLongRun(Number(e.currentTarget.value))} />
            <small>Minutes a single turn may run before the UI flags it as unusually long.</small>
          </label>
        </EditDialog>
      ) : null}
    </>
  );
}

/** What a saved override says in one line: tool · model · effort, or "Inherits default". */
export function overrideSummary(saved: AiPreference, config: AgentConfigBundle): string | null {
  const parts = [
    saved.toolId && (config.tools.find((tool) => tool.id === saved.toolId)?.displayName ?? saved.toolId),
    saved.modelPoolId && (config.pools.find((pool) => pool.id === saved.modelPoolId)?.displayName ?? saved.modelPoolId),
    saved.effort
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

function OverrideRow({ settings, config, operation, title }: {
  settings: HarnessSettings;
  config: AgentConfigBundle;
  operation: string;
  title: string;
}): VNode {
  const saved = settings.aiPreferences?.[operation] ?? {};
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<AiPreference>(saved);
  const [saving, setSaving] = useState(false);
  const summary = overrideSummary(saved, config);
  async function put(next: AiPreference, message: string): Promise<void> {
    setSaving(true);
    try {
      await api(`/api/settings/ai/${encodeURIComponent(operation)}`, { method: "PUT", body: JSON.stringify(next) });
      refresh();
      toast(message, { tone: "success" });
      setOpen(false);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save AI settings.", { tone: "error" });
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <RowButton
        label={title}
        value={summary ? <><Chip tone="ok">Overridden</Chip> <span class="settings-mono">{summary}</span></> : "Inherits default"}
        onOpen={() => { setDraft(saved); setOpen(true); }}
      />
      {open ? (
        <EditDialog
          title={title}
          description={operation === "default"
            ? "The tool, model and effort that operations use unless they override them."
            : "Leave a field on its default to inherit it."}
          saving={saving}
          onClose={() => setOpen(false)}
          onSave={() => put(draft, "AI settings saved.")}
        >
          <div class="settings-fields">
            <ChoiceEditor {...{ config, settings, operation, draft }} change={setDraft} disabled={saving}
              hiddenPoolIds={supersededPoolIds()} />
          </div>
          {summary ? (
            <button type="button" class="btn btn-sm" disabled={saving} onClick={() => void put({}, "Override cleared.")}>
              Clear override
            </button>
          ) : null}
        </EditDialog>
      ) : null}
    </>
  );
}

/** Agents → Defaults & overrides. Every row opens its own dialog. */
export function AgentDefaults({ settings, applyPatch }: { settings: HarnessSettings; applyPatch: Patch }): VNode | null {
  const config = ui.data?.agentConfig;
  const rows = aiOverrideRows();
  return (
    <div class="settings-two-col">
      <div class="settings-col">
        <SettingsBlock title="Defaults">
          <div class="settings-rows">
            <DefaultAgentRow settings={settings} applyPatch={applyPatch} />
            {config ? <SpendingRow policy={config.routingPolicy} /> : null}
          </div>
        </SettingsBlock>
        <SettingsBlock title="Run warnings" help="When a running task is flagged in the UI.">
          <div class="settings-rows"><RunWarningsRow settings={settings} applyPatch={applyPatch} /></div>
        </SettingsBlock>
      </div>
      {config ? (
        <div class="settings-col settings-col-wide">
          <SettingsBlock
            title="Per-operation overrides"
            help="Each operation inherits the default unless you override it. Click a row to change it."
            actions={<AgentTerminal settings={settings} config={config} />}
          >
            <div class="settings-rows">
              {rows.map(([operation, title]) => (
                <OverrideRow key={JSON.stringify([operation, settings.defaultAgent, settings.aiPreferences?.[operation]])}
                  settings={settings} config={config} operation={operation} title={title} />
              ))}
            </div>
          </SettingsBlock>
        </div>
      ) : null}
    </div>
  );
}
