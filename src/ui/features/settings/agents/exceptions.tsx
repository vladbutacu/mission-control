import type { VNode } from "preact";
import { useRef, useState } from "preact/hooks";
import { defaultJobTier, jobTier, type AiPreference, type AiTier } from "../../../../core/agents/config/preferences.ts";
import type { AgentConfigBundle } from "../../../../core/agents/config/types.ts";
import type { HarnessSettings } from "../../../../core/settings.ts";
import { ui } from "@ui/app/state.js";
import { toast } from "@ui/overlays/toast.js";
import { EditDialog, EditField } from "@ui/shared/components/edit-dialog.js";
import { icon } from "@ui/shell/icons.js";
import { ChoiceEditor } from "./ai-preferences.js";
import { putPreference, putTier, refresh } from "./job-save.js";
import { aiJobs, isException, jobName, resolveJob, sourceLines, TIER_NAME, type JobInfo } from "./tiers.js";
import { supersededPoolIds } from "./use-detected.js";

const CHEVRON = icon("chevron-right", 14);

function Group({ resolved }: { resolved: ReturnType<typeof resolveJob> }): VNode {
  const parts: Array<[string, string, boolean]> = [
    [resolved.toolName, "tool", resolved.from.tool === "job"],
    [resolved.model, "model", resolved.from.model === "job"]
  ];
  if (resolved.effort) parts.push([resolved.effort, "eff", resolved.from.effort === "job"]);
  return (
    <span class="v4-group">
      {parts.map(([text, kind, own], index) => (
        <>
          {index ? <i class="v4-sep" aria-hidden="true">·</i> : null}
          <span key={kind} class={`v4-g v4-g-${kind}${own ? " is-own" : ""}`} title={text}>{text}</span>
        </>
      ))}
      {resolved.effort ? null : <><i class="v4-sep" aria-hidden="true">·</i><span class="v4-g v4-na">no effort</span></>}
    </span>
  );
}

/** One exception: a full-width row, name and project left, what the job uses on the right, where it comes from below. */
function ExceptionRow({ job, settings, config, buttonRef, onOpen }: {
  job: JobInfo; settings: HarnessSettings; config: AgentConfigBundle;
  buttonRef: (el: HTMLButtonElement | null) => void; onOpen: () => void;
}): VNode {
  const resolved = resolveJob(settings, config, job.key);
  const moved = jobTier(settings, job.key) !== defaultJobTier(job.key);
  return (
    <button type="button" class="v4-exc" aria-label={`Edit exception ${jobName(job)}`} ref={buttonRef} onClick={onOpen}>
      <span class="v4-exc-name">
        <span class="v4-exc-title" title={jobName(job)}>{job.title}</span>
        <span class="v4-exc-sub">
          {job.project ? <span class="v4-proj">{job.project}</span> : null}
          <span>{moved ? `Moved to ${TIER_NAME[resolved.tier]}` : `Runs on ${TIER_NAME[resolved.tier]}, own settings`}</span>
        </span>
      </span>
      <span class="v4-exc-val">
        <Group resolved={resolved} />
        <span class="v4-exc-src">{sourceLines(resolved.from, resolved.effort !== null).map((line) => <span key={line}>{line}</span>)}</span>
      </span>
      <span class="v4-chev" aria-hidden="true" dangerouslySetInnerHTML={{ __html: CHEVRON }} />
    </button>
  );
}

function ExceptionDialog({ job, jobs, settings, config, onClose }: {
  /** Null while adding: the job is chosen in the dialog. */
  job: JobInfo | null; jobs: JobInfo[]; settings: HarnessSettings; config: AgentConfigBundle; onClose: () => void;
}): VNode {
  const [key, setKey] = useState(job?.key ?? "");
  const current = jobs.find((entry) => entry.key === key);
  const [draft, setDraft] = useState<AiPreference>(job ? { ...settings.aiPreferences?.[job.key] } : {});
  const [tier, setTier] = useState<AiTier>(job ? jobTier(settings, job.key) : "light");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const adding = job === null;
  const saved: AiPreference = job ? { ...settings.aiPreferences?.[job.key] } : {};
  const choices = adding ? jobs.filter((entry) => !isException(settings, entry.key)) : jobs;
  // The pickers read the tier from settings, so show them the tier chosen in this dialog.
  const preview: HarnessSettings = { ...settings, aiJobTiers: { ...settings.aiJobTiers, ...(key ? { [key]: tier } : {}) } };
  const withDraft: HarnessSettings = { ...preview, aiPreferences: { ...preview.aiPreferences, ...(key ? { [key]: draft } : {}) } };
  const dirty = adding ? Boolean(key) : tier !== jobTier(settings, key) ||
    draft.toolId !== saved.toolId || draft.modelPoolId !== saved.modelPoolId || draft.effort !== saved.effort;

  async function run(work: () => Promise<void>, message: string): Promise<void> {
    setBusy(true);
    try {
      await work();
      refresh();
      toast(message, { tone: "success" });
      onClose();
    } catch (failure) {
      toast(failure instanceof Error ? failure.message : "Could not save the exception.", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  function save(): Promise<void> | void {
    if (!current) { setError("Choose a job."); return; }
    if (!Object.keys(draft).length && tier === defaultJobTier(key)) {
      setError("Pick an agent, model or effort, or move the job to the other agent.");
      return;
    }
    setError(null);
    return run(async () => {
      await putPreference(key, draft);
      await putTier(key, tier);
    }, "Exception saved.");
  }

  return (
    <EditDialog open title={job ? jobName(job) : "Add exception"} busy={busy} dirty={dirty} error={error}
      description={adding ? "Choose a job, then give it its own agent or move it to the other agent."
        : 'Leave a field on "Same as …" to follow the agent this job runs on.'}
      onClose={onClose} onSubmit={save}
      {...(!adding && job ? { destructive: {
        label: "Remove exception",
        confirmText: `${jobName(job)} will follow ${TIER_NAME[defaultJobTier(job.key)]} again.`,
        confirmLabel: "Yes, remove exception",
        onConfirm: () => run(async () => { await putPreference(job.key, {}); await putTier(job.key, defaultJobTier(job.key)); }, "Exception removed.")
      } } : {})}
    >
      {adding ? (
        <EditField label="Job" htmlFor="exception-job">
          <select id="exception-job" class="select" value={key}
            onChange={(e) => { setKey(e.currentTarget.value); setDraft({}); const next = e.currentTarget.value; setTier(next ? defaultJobTier(next) : "light"); }}>
            <option value="">Choose a job…</option>
            {choices.map((entry) => <option key={entry.key} value={entry.key}>{jobName(entry)}</option>)}
          </select>
        </EditField>
      ) : null}
      {current ? (
        <>
          <EditField label="Runs on" htmlFor="exception-tier">
            <select id="exception-tier" class="select" value={tier} onChange={(e) => setTier(e.currentTarget.value as AiTier)}>
              {(["light", "main"] as const).map((entry) => (
                <option key={entry} value={entry}>{TIER_NAME[entry]}{defaultJobTier(key) === entry ? " (default for this job)" : ""}</option>
              ))}
            </select>
          </EditField>
          <div class="settings-fields">
            <ChoiceEditor {...{ config, draft }} settings={preview} operation={key} change={setDraft} disabled={busy}
              hiddenPoolIds={supersededPoolIds()} />
          </div>
          <p class="v4-result" aria-live="polite">
            <span>This job will use</span>{" "}
            <b>{(() => { const r = resolveJob(withDraft, config, key); return [r.toolName, r.model, r.effort].filter(Boolean).join(" · "); })()}</b>
          </p>
        </>
      ) : null}
    </EditDialog>
  );
}

/** Advanced → Exceptions: only the jobs set differently from their agent, plus Add exception. */
export function Exceptions({ settings, config }: { settings: HarnessSettings; config: AgentConfigBundle }): VNode {
  const jobs = aiJobs(ui.data?.autonomyJobs, settings);
  const list = jobs.filter((job) => isException(settings, job.key));
  const [open, setOpen] = useState<string | null>(null);
  const buttons = useRef<Record<string, HTMLButtonElement | null>>({});
  const addButton = useRef<HTMLButtonElement | null>(null);
  const close = (key: string) => () => {
    setOpen(null);
    requestAnimationFrame(() => (buttons.current[key] ?? addButton.current)?.focus());
  };
  const selected = list.find((job) => job.key === open) ?? null;
  return (
    <div class="v4-adv-body">
      <div class="v4-adv-intro">
        <p class="v4-sec-desc">
          A job follows its agent above. An exception gives one job its own agent, model or effort, or moves it to the other agent.
        </p>
        <button type="button" class="btn btn-sm v4-add" ref={addButton} onClick={() => setOpen("")}>Add exception</button>
      </div>
      <div class="v4-exc-list">
        {list.length ? list.map((job) => (
          <ExceptionRow key={job.key} job={job} settings={settings} config={config}
            buttonRef={(el) => { buttons.current[job.key] = el; }} onOpen={() => setOpen(job.key)} />
        )) : <p class="v4-empty">No exceptions. Every job follows its agent.</p>}
      </div>
      {open === "" ? <ExceptionDialog job={null} jobs={jobs} settings={settings} config={config} onClose={close("")} /> : null}
      {selected ? <ExceptionDialog job={selected} jobs={jobs} settings={settings} config={config} onClose={close(selected.key)} /> : null}
    </div>
  );
}
