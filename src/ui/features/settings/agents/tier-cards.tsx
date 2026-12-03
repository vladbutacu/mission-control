import type { VNode } from "preact";
import { useRef, useState } from "preact/hooks";
import { jobTier, type AiPreference, type AiTier } from "../../../../core/agents/config/preferences.ts";
import { EFFORT_LEVELS, isEffortLevel } from "../../../../core/types.ts";
import type { AgentConfigBundle } from "../../../../core/agents/config/types.ts";
import type { HarnessSettings } from "../../../../core/settings.ts";
import { ui } from "@ui/app/state.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { icon } from "@ui/shell/icons.js";
import { ChoiceEditor } from "./ai-preferences.js";
import { putPreference, refresh } from "./job-save.js";
import { aiJobs, jobName, modelLabel, resolveTier, runsLine, sourceLines, TIER_NAME, type JobInfo, type Resolved } from "./tiers.js";
import { supersededPoolIds } from "./use-detected.js";

type Patch = (patch: Partial<HarnessSettings>, silent?: boolean) => Promise<void>;

const DESCRIPTION: Record<AiTier, string> = {
  main: "Used for work that needs care, and by any job without its own setting.",
  light: "Small, quick jobs. Pick a cheaper, local or free model to save money."
};

function Field({ label, value, own }: { label: string; value: string; own: boolean }): VNode {
  return (
    <span class="v4-f">
      <span class="v4-k">{label}</span>
      <span class={`v4-x${own ? " is-own" : ""}`} title={value}>{value}</span>
    </span>
  );
}

/** One tier as a card: what it uses, where each part comes from, which jobs run on it. The whole card opens the dialog. */
function TierCard({ tier, resolved, source, runs, onOpen, buttonRef }: {
  tier: AiTier; resolved: Resolved; source: string[]; runs: string; onOpen: () => void;
  buttonRef: (el: HTMLButtonElement | null) => void;
}): VNode {
  const own = tier === "main" ? "main" : "light";
  return (
    <button type="button" class="v4-card v4-tier" aria-label={`Edit ${TIER_NAME[tier]}`} ref={buttonRef} onClick={onOpen}>
      <span class="v4-card-head">
        <span class="v4-title">{TIER_NAME[tier]}</span>
        <span class="v4-chev" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon("chevron-right", 14) }} />
      </span>
      <span class="v4-desc">{DESCRIPTION[tier]}</span>
      <span class="v4-fields">
        <Field label="Agent" value={resolved.toolName} own={resolved.from.tool === own} />
        <Field label="Model" value={resolved.model} own={resolved.from.model === own} />
        <Field label="Effort" value={resolved.effort ?? "Not available"} own={resolved.effort !== null && resolved.from.effort === own} />
      </span>
      <span class="v4-source">{source.map((line) => <span key={line}>{line}</span>)}</span>
      <span class="v4-runs">{runs}</span>
    </button>
  );
}

function usesLine(subject: string, resolved: Resolved): VNode {
  return (
    <p class="v4-result" aria-live="polite">
      <span>{subject}</span> <b>{[resolved.toolName, resolved.model, resolved.effort].filter(Boolean).join(" · ")}</b>
    </p>
  );
}

function JobList({ settings, jobs, tier }: { settings: HarnessSettings; jobs: JobInfo[]; tier: AiTier }): VNode {
  const names = jobs.filter((job) => jobTier(settings, job.key) === tier).map(jobName);
  return <p class="edit-field-hint"><b>Runs {names.length} jobs:</b> {names.join(", ")}. To move one, add an exception.</p>;
}

function MainDialog({ settings, config, applyPatch, onClose }: {
  settings: HarnessSettings; config: AgentConfigBundle; applyPatch: Patch; onClose: () => void;
}): VNode {
  const saved: AiPreference = { ...settings.aiPreferences?.["default"] };
  const [toolId, setToolId] = useState(settings.defaultAgent);
  const [model, setModel] = useState(saved.modelPoolId ?? "");
  const [effort, setEffort] = useState<string>(saved.effort ?? "");
  const [busy, setBusy] = useState(false);
  const hidden = supersededPoolIds();
  const tool = config.tools.find((entry) => entry.id === toolId);
  const pools = config.pools.filter((pool) => tool?.enabled && pool.toolId === toolId && pool.enabled && !hidden.has(pool.id));
  const draft: HarnessSettings = {
    ...settings,
    defaultAgent: toolId,
    aiPreferences: { ...settings.aiPreferences, default: {
      ...(model && pools.some((pool) => pool.id === model) ? { modelPoolId: model } : {}),
      ...(tool?.supportsEffort && isEffortLevel(effort) ? { effort } : {})
    } }
  };
  const dirty = toolId !== settings.defaultAgent || model !== (saved.modelPoolId ?? "") || effort !== (saved.effort ?? "");
  async function save(): Promise<void> {
    setBusy(true);
    try {
      if (toolId !== settings.defaultAgent) await applyPatch({ defaultAgent: toolId });
      await putPreference("default", draft.aiPreferences?.["default"] ?? {});
      refresh();
      toast("Main agent saved.", { tone: "success" });
      onClose();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save the Main agent.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <EditDialog open title="Main agent" description={DESCRIPTION.main} busy={busy} dirty={dirty} onClose={onClose} onSubmit={save}>
      <EditField label="Agent" htmlFor="main-agent-tool">
        <select id="main-agent-tool" class="select" value={toolId} onChange={(e) => { setToolId(e.currentTarget.value); setModel(""); }}>
          {config.tools.map((entry) => <option key={entry.id} value={entry.id} disabled={!entry.enabled}>{entry.displayName}</option>)}
        </select>
      </EditField>
      <EditField label="Model" htmlFor="main-agent-model">
        <select id="main-agent-model" class="select" value={model} onChange={(e) => setModel(e.currentTarget.value)}>
          <option value="">Automatic model</option>
          {pools.map((pool) => <option key={pool.id} value={pool.id}>{modelLabel(pool)}</option>)}
        </select>
      </EditField>
      {tool?.supportsEffort ? (
        <EditField label="Reasoning effort" htmlFor="main-agent-effort">
          <select id="main-agent-effort" class="select" value={effort} onChange={(e) => setEffort(e.currentTarget.value)}>
            <option value="">Provider default</option>
            {EFFORT_LEVELS.map((level) => <option key={level} value={level}>{level}</option>)}
          </select>
        </EditField>
      ) : (
        <p class="edit-field-hint">{tool?.displayName ?? "This agent"} has no effort setting.</p>
      )}
      {usesLine("Main agent is", resolveTier(draft, config, "main"))}
    </EditDialog>
  );
}

function LightDialog({ settings, config, jobs, onClose }: {
  settings: HarnessSettings; config: AgentConfigBundle; jobs: JobInfo[]; onClose: () => void;
}): VNode {
  const saved: AiPreference = { ...settings.aiPreferences?.["light"] };
  const [draft, setDraft] = useState<AiPreference>(saved);
  const [busy, setBusy] = useState(false);
  const dirty = draft.toolId !== saved.toolId || draft.modelPoolId !== saved.modelPoolId || draft.effort !== saved.effort;
  const preview = { ...settings, aiPreferences: { ...settings.aiPreferences, light: draft } };
  async function put(next: AiPreference, message: string): Promise<void> {
    setBusy(true);
    try {
      await putPreference("light", next);
      refresh();
      toast(message, { tone: "success" });
      onClose();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save Light jobs.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <EditDialog open title="Light jobs" busy={busy} dirty={dirty} onClose={onClose}
      description={'Small, quick jobs. Leave a field on "Same as Main agent" to follow it. A cheaper, local or free model keeps costs down.'}
      onSubmit={() => put(draft, "Light jobs saved.")}
      {...(Object.keys(saved).length ? { destructive: {
        label: "Reset to Main agent",
        confirmText: "Light jobs will follow the Main agent again.",
        confirmLabel: "Yes, reset to Main agent",
        onConfirm: () => put({}, "Light jobs follow the Main agent.")
      } } : {})}
    >
      <div class="settings-fields">
        <ChoiceEditor {...{ config, settings, draft }} operation="light" change={setDraft} disabled={busy}
          hiddenPoolIds={supersededPoolIds()} />
      </div>
      {usesLine("Light jobs will use", resolveTier(preview, config, "light"))}
      <JobList settings={settings} jobs={jobs} tier="light" />
    </EditDialog>
  );
}

/** Row 1 of the page: Main agent and Light jobs side by side, same structure. */
export function TierCards({ settings, config, applyPatch }: {
  settings: HarnessSettings; config: AgentConfigBundle; applyPatch: Patch;
}): VNode {
  const [open, setOpen] = useState<AiTier | null>(null);
  const buttons = useRef<Partial<Record<AiTier, HTMLButtonElement | null>>>({});
  // The dialog unmounts with its card, so give focus back to the card that opened it.
  const close = (tier: AiTier) => () => { setOpen(null); requestAnimationFrame(() => buttons.current[tier]?.focus()); };
  const jobs = aiJobs(ui.data?.autonomyJobs, settings);
  const main = resolveTier(settings, config, "main");
  const light = resolveTier(settings, config, "light");
  const lightSaved = settings.aiPreferences?.["light"];
  const sameAsMain = !lightSaved?.toolId && !lightSaved?.modelPoolId && !lightSaved?.effort;
  const hasEffort = light.effort !== null;
  return (
    <>
    <div class="v4-two v4-tiers">
      <TierCard tier="main" resolved={main} source={["Set by you"]} runs={runsLine(settings, jobs, "main")} onOpen={() => setOpen("main")}
        buttonRef={(el) => { buttons.current.main = el; }} />
      <TierCard tier="light" resolved={light} runs={runsLine(settings, jobs, "light")} onOpen={() => setOpen("light")}
        buttonRef={(el) => { buttons.current.light = el; }}
        source={sameAsMain ? ["Same as Main agent"] : sourceLines(light.from, hasEffort)} />
    </div>
      {open === "main" ? <MainDialog settings={settings} config={config} applyPatch={applyPatch} onClose={close("main")} /> : null}
      {open === "light" ? <LightDialog settings={settings} config={config} jobs={jobs} onClose={close("light")} /> : null}
    </>
  );
}
