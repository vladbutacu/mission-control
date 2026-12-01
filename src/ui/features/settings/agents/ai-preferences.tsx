import { useEffect, useRef, useState } from "preact/hooks";
import { AI_OPERATIONS, effectiveAiPreference, type AiPreference } from "../../../../core/agents/config/preferences.ts";
import type { AgentConfigBundle } from "../../../../core/agents/config/types.ts";
import type { HarnessSettings } from "../../../../core/settings.ts";
import { EFFORT_LEVELS, isEffortLevel } from "../../../../core/types.ts";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import { toast } from "@ui/overlays/toast.js";
import { TerminalPane, type TerminalSessionInfo } from "@ui/shared/components/terminal-pane.js";

interface ChoiceEditorProps {
  config: AgentConfigBundle;
  settings: HarnessSettings;
  operation: string;
  draft: AiPreference;
  change: (choice: AiPreference) => void;
  disabled: boolean;
  launch?: boolean;
}

function ChoiceEditor({ config, settings, operation, draft, change, disabled, launch }: ChoiceEditorProps) {
  const appDefault = operation === "default";
  const base = launch
    ? settings
    : { ...settings, aiPreferences: Object.fromEntries(
        Object.entries(settings.aiPreferences ?? {}).filter(([key]) => key !== operation)
      ) };
  const effective = effectiveAiPreference(base, config, operation, draft);
  const tool = config.tools.find((entry) => entry.id === effective.toolId);
  const pools = config.pools.filter((pool) => tool?.enabled && pool.toolId === effective.toolId && pool.enabled &&
    (appDefault || operation === "terminal" || pool.capabilities.includes("author"))
  );
  const inherited = effectiveAiPreference(base, config, operation, draft.toolId ? { toolId: draft.toolId } : undefined);
  const label = (id: string) => config.tools.find((entry) => entry.id === id)?.displayName ?? id;
  const inheritedModel = config.pools.find((pool) => pool.id === inherited.modelPoolId)?.displayName ?? inherited.modelPoolId;
  const inheritedToolId = effectiveAiPreference(base, config, operation).toolId;
  const workflowAuthor = operation === "merge-request" && !settings.aiPreferences?.["default"] &&
    !draft.modelPoolId && !draft.effort;
  const origin = (field: keyof AiPreference) => {
    const value = field === "toolId" ? inheritedToolId : inherited[field];
    const terminalValue = settings.aiPreferences?.[operation]?.[field];
    return launch && terminalValue && terminalValue === value ? "Terminal setting" : "App default";
  };
  function pickTool(toolId: string): void {
    const nextTool = toolId || inheritedToolId;
    const pool = pools.find((entry) => entry.id === draft.modelPoolId && entry.toolId === nextTool);
    change({
      ...(toolId ? { toolId } : {}),
      ...(pool ? { modelPoolId: pool.id } : {}),
      ...(draft.effort && config.tools.find((entry) => entry.id === nextTool)?.supportsEffort
        ? { effort: draft.effort } : {})
    });
  }

  return (
    <>
      {!appDefault && (
        <select class="select settings-control" aria-label="Tool" value={draft.toolId ?? ""} disabled={disabled}
          onChange={(event) => pickTool(event.currentTarget.value)}>
          <option value="">{workflowAuthor ? "Workflow author" : `${origin("toolId")} (${label(inheritedToolId)})`}</option>
          {config.tools.filter((entry) => (operation !== "terminal" || entry.adapter !== "acp") || entry.id === draft.toolId)
            .map((entry) => <option value={entry.id} key={entry.id} disabled={!entry.enabled}>{entry.displayName}</option>)}
          {draft.toolId && !config.tools.some((entry) => entry.id === draft.toolId) &&
            <option disabled value={draft.toolId}>{draft.toolId} (unavailable)</option>}
        </select>
      )}
      <select class="select settings-control" aria-label="Model" value={draft.modelPoolId ?? ""} disabled={disabled}
        onChange={(event) => {
          const { modelPoolId: _model, ...rest } = draft;
          const modelPoolId = event.currentTarget.value;
          change(modelPoolId ? { ...rest, modelPoolId } : rest);
        }}>
        <option value="">{inheritedModel ? `${origin("modelPoolId")} (${inheritedModel})` : "Automatic model"}</option>
        {pools.map((pool) => <option value={pool.id} key={pool.id}>{pool.displayName}</option>)}
        {draft.modelPoolId && !pools.some((pool) => pool.id === draft.modelPoolId) &&
          <option disabled value={draft.modelPoolId}>{draft.modelPoolId} (unavailable)</option>}
      </select>
      <select class="select settings-control" aria-label="Reasoning effort" value={draft.effort ?? ""}
        disabled={disabled || (!tool?.supportsEffort && !draft.effort)}
        onChange={(event) => {
          const { effort: _effort, ...rest } = draft;
          const effort = event.currentTarget.value;
          change(isEffortLevel(effort) ? { ...rest, effort } : rest);
        }}>
        <option value="">{tool?.supportsEffort
          ? inherited.effort ? `${origin("effort")} (${inherited.effort})`
            : workflowAuthor ? "Workflow default (low)" : "Provider default"
          : "Effort unavailable for this tool"}</option>
        {EFFORT_LEVELS.map((effort) => <option value={effort} key={effort} disabled={!tool?.supportsEffort}>{effort}</option>)}
      </select>
    </>
  );
}

function PreferenceRow({ settings, config, operation, title }: {
  settings: HarnessSettings;
  config: AgentConfigBundle;
  operation: string;
  title: string;
}) {
  const saved = settings.aiPreferences?.[operation] ?? {};
  const [draft, setDraft] = useState<AiPreference>(saved);
  const [saving, setSaving] = useState(false);
  const changed = draft.toolId !== saved.toolId || draft.modelPoolId !== saved.modelPoolId || draft.effort !== saved.effort;
  const fields = [draft.toolId && "tool", draft.modelPoolId && "model", draft.effort && "effort"].filter(Boolean);

  async function save(): Promise<void> {
    setSaving(true);
    try {
      await api(`/api/settings/ai/${encodeURIComponent(operation)}`, { method: "PUT", body: JSON.stringify(draft) });
      document.dispatchEvent(new CustomEvent("harness:refresh"));
      toast("AI settings saved.", { tone: "success" });
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save AI settings.", { tone: "error" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div class="settings-row ai-preference-row" role="group" aria-label={title}>
      <div class="settings-row-copy">
        <div class="settings-row-label">{title}</div>
        {fields.length > 0 && (
          <div class="settings-row-desc">{operation === "default" ? "App settings" : "Operation overrides"} · {fields.join(", ")}</div>
        )}
      </div>
      <div class="settings-row-control ai-preference-controls">
        <ChoiceEditor {...{ config, settings, operation, draft }} change={setDraft} disabled={saving} />
        <button type="button" class="btn btn-sm" disabled={saving || !changed}
          onClick={() => void save()}>Save</button>
      </div>
    </div>
  );
}

function AgentTerminal({ settings, config }: { settings: HarnessSettings; config: AgentConfigBundle }) {
  const [draft, setDraft] = useState<AiPreference>({});
  const [busy, setBusy] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  async function start(): Promise<void> {
    setBusy(true);
    try {
      const session = await api<TerminalSessionInfo>("/api/terminal/sessions", {
        method: "POST", body: JSON.stringify({ kind: "agent", ...draft })
      });
      if (session?.id) setSessionId(session.id);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not open the agent terminal.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!sessionId) return;
    return () => {
      void api(`/api/terminal/sessions/${sessionId}`, { method: "DELETE" }).catch(() => undefined);
    };
  }, [sessionId]);

  return (
    <>
      <button type="button" class="btn btn-sm" onClick={() => dialog.current?.showModal()}>Open agent terminal</button>
      <dialog ref={dialog} class="cli-setup-dialog" aria-label="Open agent terminal" onClose={() => setSessionId(null)}
        onCancel={(event) => { if (busy) event.preventDefault(); }}>
        <div class="cli-setup-panel">
          <div class="cli-setup-head">
            <h2 class="cli-setup-title">Agent terminal</h2>
            <button type="button" class="btn btn-sm btn-ghost" disabled={busy} onClick={() => dialog.current?.close()}>Close</button>
          </div>
          <div class="cli-setup-body">
            {sessionId ? (
              <div class="cli-setup-term"><TerminalPane sessionId={sessionId} active /></div>
            ) : (
              <div class="settings-row-control ai-preference-controls">
                <ChoiceEditor {...{ config, settings, draft }} operation="terminal" change={setDraft} disabled={busy} launch />
                <button type="button" class="btn btn-sm" disabled={busy} onClick={() => void start()}>Launch</button>
              </div>
            )}
          </div>
        </div>
      </dialog>
    </>
  );
}

const AGENT_JOB_IDS = new Set([
  "doc-gardening", "guidance-sweep", "turn-evolution-review", "project-operational-triage", "project-self-improvement"
]);

export function AiPreferences({ config }: { config: AgentConfigBundle }) {
  const settings = ui.data?.settings;
  if (!settings) return null;
  const jobs = (ui.data?.autonomyJobs ?? []).filter((job) => job.instructions || AGENT_JOB_IDS.has(job.id));
  const rows: Array<[string, string]> = [
    ["default", "Default model and effort"],
    ...Object.entries(AI_OPERATIONS),
    ...jobs.map((job): [string, string] => [
      job.scopeId ? `autonomy:${job.scopeId}:${job.id}` : `autonomy:${job.id}`,
      job.scopeLabel ? `${job.scopeLabel} · ${job.title}` : job.title
    ])
  ];
  return (
    <section class="settings-section" aria-label="AI defaults and overrides">
      <div class="catalog-section-label">AI defaults and overrides</div>
      {rows.map(([operation, title]) => (
        <PreferenceRow key={JSON.stringify([operation, settings.defaultAgent, settings.aiPreferences?.[operation]])}
          {...{ settings, config }} operation={operation} title={title} />
      ))}
      <AgentTerminal {...{ settings, config }} />
    </section>
  );
}
